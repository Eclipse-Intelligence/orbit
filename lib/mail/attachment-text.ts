import { strFromU8, unzipSync } from "fflate";

const TEXT_MAX = 30_000;
const PDF_TIMEOUT_MS = 20_000;
const FILE_MAX_BYTES = 20_000_000;
const UNZIPPED_MAX_BYTES = 40_000_000;
const ZIP_FILES_MAX = 2_000;
const SLACK = 2;

const OFFICE_TYPES: Record<string, "docx" | "xlsx" | "pptx"> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};

const PLAIN = /\.(txt|csv|tsv|md|markdown|json|ics|vcf|log|xml|html?)$/i;

type AttachmentKind = "pdf" | "docx" | "xlsx" | "pptx" | "text" | "html";

export function attachmentKind(name: string, contentType: string | null): AttachmentKind | null {
  const type = (contentType ?? "").toLowerCase().split(";")[0].trim();
  const lower = name.toLowerCase();
  if (type === "application/pdf" || lower.endsWith(".pdf")) return "pdf";
  if (OFFICE_TYPES[type]) return OFFICE_TYPES[type];
  const extension = lower.match(/\.(docx|xlsx|pptx)$/)?.[1];
  if (extension) return extension as "docx" | "xlsx" | "pptx";
  if (type === "text/html" || /\.html?$/.test(lower)) return "html";
  if (type.startsWith("text/") || type === "application/json" || PLAIN.test(lower)) return "text";
  return null;
}

function decodeEntities(text: string) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}

function decodeText(bytes: Uint8Array) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding, { fatal: false }).decode(bytes);
}

function tidy(text: string, limit: number) {
  return text
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \u00a0]+/g, " ")
    .replace(/\t+/g, "\t")
    .replace(/ *\t */g, "\t")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, limit);
}

function htmlText(html: string) {
  return decodeEntities(
    html
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
      .replace(/<\/t[dh]>/gi, "\t")
      .replace(/<[^>]+>/g, ""),
  );
}

function docxText(files: Record<string, Uint8Array>) {
  const document = files["word/document.xml"];
  if (!document) return "";
  return decodeEntities(
    strFromU8(document)
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<w:br[^>]*\/>/g, "\n")
      .replace(/<\/w:p>/g, "\n")
      .replace(/<\/w:tc>/g, "\t")
      .replace(/<[^>]+>/g, ""),
  );
}

function numbered(prefix: string, files: Record<string, Uint8Array>) {
  return Object.keys(files)
    .map((path) => ({ path, number: Number(path.match(new RegExp(`^${prefix}(\\d+)\\.xml$`))?.[1] ?? NaN) }))
    .filter((item) => Number.isFinite(item.number))
    .sort((a, b) => a.number - b.number);
}

function keptLength(text: string) {
  return text.replace(/[ \t\u00a0]+/g, " ").replace(/\n{3,}/g, "\n\n").length;
}

function untilEnough(parts: Iterable<string>, limit: number) {
  const kept: string[] = [];
  let length = 0;
  for (const part of parts) {
    kept.push(part);
    length += keptLength(part);
    if (length >= limit * SLACK) break;
  }
  return kept;
}

function pptxText(files: Record<string, Uint8Array>, limit: number) {
  const slides = function* () {
    for (const { path, number } of numbered("ppt/slides/slide", files)) {
      const xml = strFromU8(files[path]);
      const runs = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>|<\/a:p>/g)].map((match) => (match[1] === undefined ? "\n" : decodeEntities(match[1])));
      yield `Slide ${number}:\n${runs.join("")}`;
    }
  };
  return untilEnough(slides(), limit).join("\n\n");
}

function xlsxText(files: Record<string, Uint8Array>, limit: number) {
  const shared = files["xl/sharedStrings.xml"]
    ? [...strFromU8(files["xl/sharedStrings.xml"]).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((match) =>
        decodeEntities([...match[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((part) => part[1]).join("")),
      )
    : [];
  const names = files["xl/workbook.xml"] ? [...strFromU8(files["xl/workbook.xml"]).matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((match) => decodeEntities(match[1])) : [];
  const sheets = function* () {
    for (const [index, { path, number }] of numbered("xl/worksheets/sheet", files).entries()) {
      const xml = strFromU8(files[path]);
      const lines: string[] = [];
      let length = 0;
      for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        const line = [...row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)]
          .map((cell) => {
            const type = cell[1].match(/\bt="(\w+)"/)?.[1];
            const body = cell[2] ?? "";
            const value = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
            const inline = body.match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1];
            if (type === "s" && value !== undefined) return shared[Number(value)] ?? "";
            return decodeEntities(inline ?? value ?? "");
          })
          .join("\t")
          .replace(/\t+$/, "");
        if (!line) continue;
        lines.push(line);
        length += keptLength(line);
        if (length >= limit * SLACK) break;
      }
      yield `Sheet ${names[index] ?? number}:\n${lines.join("\n")}`;
    }
  };
  return untilEnough(sheets(), limit).join("\n\n");
}

function neededInZip(kind: "docx" | "xlsx" | "pptx") {
  const wanted =
    kind === "docx"
      ? /^word\/document\.xml$/
      : kind === "pptx"
        ? /^ppt\/slides\/slide\d+\.xml$/
        : /^xl\/(sharedStrings|workbook)\.xml$|^xl\/worksheets\/sheet\d+\.xml$/;
  let files = 0;
  let total = 0;
  return (file: { name: string; originalSize: number }) => {
    if (!wanted.test(file.name) || file.originalSize >= FILE_MAX_BYTES) return false;
    files += 1;
    total += file.originalSize;
    return files <= ZIP_FILES_MAX && total <= UNZIPPED_MAX_BYTES;
  };
}

async function pdfText(bytes: Uint8Array, limit: number, timeoutMs: number) {
  const { getDocumentProxy } = await import("unpdf");
  const document = await getDocumentProxy(bytes.slice());
  const stopAt = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Reading the PDF took too long.")), timeoutMs);
  });
  const read = async () => {
    const pages: string[] = [];
    let length = 0;
    for (let number = 1; number <= document.numPages; number += 1) {
      if (Date.now() > stopAt) throw new Error("Reading the PDF took too long.");
      const content = await (await document.getPage(number)).getTextContent();
      const page = content.items
        .filter((item) => "str" in item && item.str != null)
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
        .join("");
      pages.push(`Page ${number}:\n${page}`);
      length += keptLength(page);
      if (length >= limit * SLACK) break;
    }
    return pages.join("\n\n");
  };
  try {
    return await Promise.race([read(), timedOut]);
  } finally {
    clearTimeout(timer);
    await document.loadingTask.destroy().catch(() => undefined);
  }
}

export async function readAttachmentText(bytes: Uint8Array, name: string, contentType: string | null, limit = TEXT_MAX, options: { timeoutMs?: number } = {}): Promise<string | null> {
  const kind = attachmentKind(name, contentType);
  if (!kind) return null;
  let text = "";
  if (kind === "pdf") text = await pdfText(bytes, limit, options.timeoutMs ?? PDF_TIMEOUT_MS);
  else if (kind === "text") text = decodeText(bytes);
  else if (kind === "html") text = htmlText(decodeText(bytes));
  else {
    const files = unzipSync(bytes, { filter: neededInZip(kind) });
    text = kind === "docx" ? docxText(files) : kind === "pptx" ? pptxText(files, limit) : xlsxText(files, limit);
  }
  const cleaned = tidy(text, limit);
  return cleaned.replace(/(Page|Slide|Sheet) [^\n]*:\n?/g, "").trim() ? cleaned : null;
}
