import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { getDocumentProxy } from "unpdf";
import { CrmError } from "@/lib/crm/errors";
import type { ItemRow } from "@/lib/knowledge/store";
import { readObject } from "@/lib/storage";

export const ORIGINAL_BYTES_MAX = 8 * 1024 * 1024;
const HEADER_WITHIN = 1024;

export type Original = { data: Uint8Array; pages: number; sha256: string };

function refuse(message: string) {
  return new CrmError("invalid_input", message, 400, { field: "itemId" });
}

function tooBig() {
  return refuse("This PDF is over 8 MB. Make it smaller and add it again.");
}

async function countPages(data: Uint8Array) {
  const pdf = await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false });
  if (pdf.isEncrypted) return "protected";
  const pages = pdf.getPageCount();
  pdf.addPage();
  const shown = await getDocumentProxy(await pdf.save());
  return shown.numPages === pages + 1 ? pages : 0;
}

type StoredPdf = Pick<ItemRow, "title" | "file_path" | "size_bytes">;

export async function openOriginal(item: StoredPdf, fetchImpl?: typeof fetch) {
  if (!item.file_path) throw refuse(`Knowledge has no PDF for ${item.title}. Add the file again.`);
  if ((item.size_bytes ?? 0) > ORIGINAL_BYTES_MAX) throw tooBig();
  try {
    return await readObject(item.file_path, fetchImpl, "knowledge");
  } catch (error) {
    console.error("Reading an agreement's PDF failed", error);
    throw new CrmError("upstream_error", `Couldn't open ${item.title} from Knowledge. Try again.`, 502);
  }
}

export async function readOriginal(item: StoredPdf, fetchImpl?: typeof fetch): Promise<Original> {
  const data = await openOriginal(item, fetchImpl);
  if (data.byteLength > ORIGINAL_BYTES_MAX) throw tooBig();
  if (!Buffer.from(data.subarray(0, HEADER_WITHIN)).includes("%PDF-")) throw refuse("Choose a PDF. Save a Word file as a PDF first.");
  const pages = await countPages(data).catch(() => 0);
  if (pages === "protected") throw refuse("This PDF is password-protected. Add a copy without a password.");
  if (pages === 0) throw refuse("Couldn't read this PDF. Save it as a PDF again and add that copy.");
  return { data, pages, sha256: createHash("sha256").update(data).digest("hex") };
}
