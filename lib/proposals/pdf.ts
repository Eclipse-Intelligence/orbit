import fontkit from "@pdf-lib/fontkit";
import { degrees, PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib";
import { numberPages, renderDocPdf } from "@/lib/docs/pdf";
import { loadFonts } from "@/lib/pdf-fonts";
import {
  bandAccent,
  BILLING_LABELS,
  BILLINGS,
  formatMoney,
  longDate,
  businessLines,
  parseBody,
  clientParty,
  senderCompany,
  type Block,
  type Content,
  type Inline,
} from "@/lib/proposals/model";
import { logoForDarkBand } from "@/lib/proposals/png";

export type PdfSignature = {
  role: "client" | "sender";
  name: string;
  title: string | null;
  company: string | null;
  signatureText: string;
  signatureImage: string | null;
  signedAt: string;
  ip: string | null;
  method: string;
  email: string;
  userAgent?: string | null;
  consent?: string | null;
};

export type PdfEvent = { type: string; at: string; who: string | null; ip: string | null };

type Fonts = { regular: PDFFont; bold: PDFFont; italic: PDFFont };

const WIDTH = 595.28;
const HEIGHT = 841.89;
const MARGIN = 56;
const INK = rgb(0.11, 0.11, 0.13);
const MUTED = rgb(0.42, 0.43, 0.47);
const RULE = rgb(0.88, 0.88, 0.9);
const BAND = rgb(0.059, 0.059, 0.075);
const ON_BAND = rgb(1, 1, 1);
const ON_BAND_SOFT = rgb(0.78, 0.78, 0.8);
const ON_BAND_MUTED = rgb(0.66, 0.66, 0.7);

const REPLACEMENTS: Record<string, string> = { "\u00a0": " ", "\u202f": " " };
let glyphs: Set<number> = new Set();

function clean(value: string) {
  return [...value.normalize("NFC").replace(/\t/g, "  ")]
    .map((char) => {
      if (REPLACEMENTS[char]) return REPLACEMENTS[char];
      if (char === "\n") return char;
      const point = char.codePointAt(0) ?? 0;
      return point < 0x20 ? " " : glyphs.size === 0 || glyphs.has(point) ? char : "?";
    })
    .join("");
}

function londonTime(value: string) {
  const date = new Date(value);
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(date);
  return `${longDate(date)} at ${time} UK time`;
}

function hexColour(value: string): RGB {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
  if (!match) return rgb(0.25, 0.14, 0.98);
  return rgb(parseInt(match[1], 16) / 255, parseInt(match[2], 16) / 255, parseInt(match[3], 16) / 255);
}

class Writer {
  page: PDFPage;
  y = HEIGHT - MARGIN;

  constructor(
    private pdf: PDFDocument,
    private fonts: Fonts,
    private footer: string | null,
  ) {
    this.page = this.newPage();
  }

  newPage() {
    const page = this.pdf.addPage([WIDTH, HEIGHT]);
    if (this.footer) page.drawText(clean(this.footer), { x: MARGIN, y: 28, size: 8, font: this.fonts.regular, color: MUTED });
    this.page = page;
    this.y = HEIGHT - MARGIN;
    return page;
  }

  space(height: number) {
    if (this.y - height < MARGIN + 20) this.newPage();
  }

  gap(height: number) {
    this.y -= height;
  }

  lines(parts: Inline[], options: { size: number; font?: PDFFont; color?: RGB; indent?: number; leading?: number; width?: number }) {
    const size = options.size;
    const leading = options.leading ?? size * 1.45;
    const maxWidth = options.width ?? WIDTH - MARGIN * 2 - (options.indent ?? 0);
    type Word = { text: string; font: PDFFont; color: RGB };
    const words: (Word | "\n")[] = [];
    for (const part of parts) {
      const font = part.bold ? this.fonts.bold : (options.font ?? this.fonts.regular);
      const color = part.href ? rgb(0.15, 0.3, 0.75) : (options.color ?? INK);
      const value = clean(part.href ? `${part.text} (${part.href})` : part.text);
      const segments = value.split("\n");
      segments.forEach((segment, index) => {
        if (index > 0) words.push("\n");
        for (const word of segment.split(/(\s+)/)) {
          if (!word) continue;
          if (font.widthOfTextAtSize(word, options.size) <= maxWidth) {
            words.push({ text: word, font, color });
            continue;
          }
          let piece = "";
          for (const char of word) {
            if (piece && font.widthOfTextAtSize(piece + char, options.size) > maxWidth) {
              words.push({ text: piece, font, color });
              words.push({ text: " ", font, color });
              piece = "";
            }
            piece += char;
          }
          if (piece) words.push({ text: piece, font, color });
        }
      });
    }
    let line: Word[] = [];
    let width = 0;
    const flush = () => {
      this.space(leading);
      let x = MARGIN + (options.indent ?? 0);
      const runs: Word[] = [];
      for (const word of line) {
        const last = runs.at(-1);
        if (last && last.font === word.font && last.color === word.color) last.text += word.text;
        else runs.push({ ...word });
      }
      for (const run of runs) {
        const text = run.text.replace(/\s+$/, "");
        if (text) this.page.drawText(text, { x, y: this.y - size, size, font: run.font, color: run.color });
        x += run.font.widthOfTextAtSize(run.text, size);
      }
      this.y -= leading;
      line = [];
      width = 0;
    };
    for (const word of words) {
      if (word === "\n") {
        flush();
        continue;
      }
      const wordWidth = word.font.widthOfTextAtSize(word.text, size);
      if (width + wordWidth > maxWidth && line.length && word.text.trim()) {
        flush();
        if (!word.text.trim()) continue;
      }
      if (!line.length && !word.text.trim()) continue;
      line.push(word);
      width += wordWidth;
    }
    if (line.length) flush();
  }

  rule(colour: RGB = RULE) {
    this.space(12);
    this.page.drawLine({ start: { x: MARGIN, y: this.y }, end: { x: WIDTH - MARGIN, y: this.y }, thickness: 0.6, color: colour });
    this.y -= 12;
  }
}

function body(writer: Writer, fonts: Fonts, value: string) {
  for (const paragraph of parseBody(value)) {
    if (paragraph.kind === "subheading") {
      writer.gap(4);
      writer.lines(paragraph.parts, { size: 11.5, font: fonts.bold });
    } else if (paragraph.kind === "bullet") {
      writer.space(16);
      writer.page.drawText("•", { x: MARGIN + 4, y: writer.y - 10.5, size: 10.5, font: fonts.regular, color: INK });
      writer.lines(paragraph.parts, { size: 10.5, indent: 16 });
    } else {
      writer.lines(paragraph.parts, { size: 10.5 });
      writer.gap(5);
    }
  }
}

function pricing(writer: Writer, fonts: Fonts, content: Content) {
  const right = WIDTH - MARGIN;
  writer.space(24);
  writer.page.drawText("Item", { x: MARGIN, y: writer.y - 9, size: 8.5, font: fonts.bold, color: MUTED });
  for (const [label, x] of [
    ["Billing", right - 230],
    ["Qty", right - 140],
    ["Amount", right - fonts.bold.widthOfTextAtSize("Amount", 8.5)],
  ] as const) {
    writer.page.drawText(label, { x, y: writer.y - 9, size: 8.5, font: fonts.bold, color: MUTED });
  }
  writer.gap(16);
  writer.rule();
  for (const item of content.items) {
    writer.space(30);
    const top = writer.y;
    const amount = formatMoney(item.unitPrice * item.quantity, content.currency);
    writer.page.drawText(BILLING_LABELS[item.billing], { x: right - 230, y: top - 10.5, size: 10, font: fonts.regular, color: INK });
    writer.page.drawText(String(item.quantity), { x: right - 140, y: top - 10.5, size: 10, font: fonts.regular, color: INK });
    const amountText = clean(amount);
    writer.page.drawText(amountText, { x: right - fonts.regular.widthOfTextAtSize(amountText, 10), y: top - 10.5, size: 10, font: fonts.regular, color: INK });
    const saved = writer.y;
    writer.y = top;
    const column = right - 230 - MARGIN - 14;
    writer.lines([{ text: item.name, bold: true }], { size: 10.5, width: column });
    if (item.description) writer.lines([{ text: item.description }], { size: 9.5, color: MUTED, width: column });
    writer.y = Math.min(writer.y, saved);
    writer.gap(4);
    writer.rule();
  }
  for (const billing of BILLINGS) {
    const total = content.totals[billing];
    if (!total) continue;
    writer.space(18);
    const label = billing === "one_off" ? "Total one-off" : billing === "monthly" ? "Total a month" : "Total a year";
    writer.page.drawText(label, { x: right - 230, y: writer.y - 11, size: 10.5, font: fonts.bold, color: INK });
    const totalText = clean(formatMoney(total, content.currency));
    writer.page.drawText(totalText, { x: right - fonts.bold.widthOfTextAtSize(totalText, 10.5), y: writer.y - 11, size: 10.5, font: fonts.bold, color: INK });
    writer.gap(18);
  }
}

async function signatures(pdf: PDFDocument, writer: Writer, fonts: Fonts, content: Content, signed: PdfSignature[]) {
  writer.space(230);
  writer.gap(10);
  writer.lines([{ text: "Signatures" }], { size: 15, font: fonts.bold });
  writer.gap(4);
  writer.lines([{ text: content.consent }], { size: 9, color: MUTED });
  writer.gap(8);
  for (const role of ["client", "sender"] as const) {
    const party = role === "client" ? content.client : content.sender;
    const signature = signed.find((item) => item.role === role);
    writer.space(110);
    writer.lines([{ text: `For ${role === "client" ? clientParty(content, signature) : senderCompany(content)}`, bold: true }], { size: 10 });
    let drawn = false;
    if (signature?.signatureImage?.startsWith("data:image/png;base64,")) {
      try {
        const image = await pdf.embedPng(Buffer.from(signature.signatureImage.slice(22), "base64"));
        const scaled = image.scaleToFit(180, 50);
        writer.space(56);
        writer.page.drawImage(image, { x: MARGIN, y: writer.y - scaled.height, width: scaled.width, height: scaled.height });
        writer.gap(scaled.height + 4);
        drawn = true;
      } catch {
        drawn = false;
      }
    }
    if (signature && !drawn) {
      writer.lines([{ text: signature.signatureText }], { size: 20, font: fonts.italic });
    } else if (!signature) {
      writer.gap(26);
    }
    writer.page.drawLine({ start: { x: MARGIN, y: writer.y }, end: { x: MARGIN + 240, y: writer.y }, thickness: 0.6, color: MUTED });
    writer.gap(6);
    const name = signature?.name ?? party.name;
    const title = signature?.title ?? party.title;
    writer.lines([{ text: `${name}${title ? `, ${title}` : ""}` }], { size: 9.5 });
    writer.lines([{ text: signature ? `Signed ${londonTime(signature.signedAt)}` : "Not signed yet" }], {
      size: 9,
      color: MUTED,
    });
    writer.gap(12);
  }
}

function wrap(text: string, font: PDFFont, size: number, width: number) {
  const lines: string[] = [];
  for (const paragraph of clean(text).split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && font.widthOfTextAtSize(next, size) > width) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
      while (font.widthOfTextAtSize(line, size) > width && line.length > 1) {
        let cut = line.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > width) cut -= 1;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

async function band(pdf: PDFDocument, writer: Writer, fonts: Fonts, content: Content, accent: RGB) {
  const cover = content.blocks.find((block): block is Extract<Block, { type: "cover" }> => block.type === "cover");
  const inner = WIDTH - MARGIN * 2;
  const detailsWidth = 190;
  const details = businessLines(content.business).flatMap((line) =>
    wrap(line.text, line.key === "name" ? fonts.bold : fonts.regular, 8.5, detailsWidth).map((text) => ({ text, bold: line.key === "name" })),
  );
  const logoFile = logoForDarkBand(content.logo);
  const logo = logoFile ? await pdf.embedPng(logoFile).catch(() => null) : null;
  const logoBox = logo ? logo.scaleToFit(Math.min(170, inner - detailsWidth - 24), 40) : { width: 40, height: 5 };
  const detailsHeight = details.length * 12;
  const topHeight = Math.max(logoBox.height, detailsHeight);
  const title = wrap(cover?.title || content.title, fonts.bold, 26, inner).slice(0, 4);
  const subtitle = cover?.subtitle ? wrap(cover.subtitle, fonts.regular, 12, inner).slice(0, 8) : [];
  const meta = [`Issued ${longDate(content.issuedAt)}`, content.validUntil ? `Valid until ${longDate(content.validUntil)}` : "", `From ${content.sender.name}`].filter(Boolean).join(" · ");
  const metaLines = wrap(meta, fonts.regular, 9.5, inner);
  const padding = 40;
  const height = padding + topHeight + 44 + title.length * 32 + (subtitle.length ? 6 + subtitle.length * 17 : 0) + 12 + metaLines.length * 14 + padding;
  const page = writer.page;
  page.drawRectangle({ x: 0, y: HEIGHT - height, width: WIDTH, height, color: BAND });
  page.drawRectangle({ x: 0, y: HEIGHT - height, width: WIDTH, height: 3, color: accent });
  let y = HEIGHT - padding;
  if (logo && logoFile) {
    page.drawImage(logo, { x: MARGIN, y: y - logoBox.height, width: logoBox.width, height: logoBox.height });
  } else {
    page.drawRectangle({ x: MARGIN, y: y - 5, width: 40, height: 5, color: accent });
  }
  details.forEach((line, index) => {
    const font = line.bold ? fonts.bold : fonts.regular;
    page.drawText(line.text, { x: WIDTH - MARGIN - font.widthOfTextAtSize(line.text, 8.5), y: y - 9 - index * 12, size: 8.5, font, color: line.bold ? ON_BAND : ON_BAND_SOFT });
  });
  y -= topHeight + 44;
  for (const line of title) {
    page.drawText(line, { x: MARGIN, y: y - 24, size: 26, font: fonts.bold, color: ON_BAND });
    y -= 32;
  }
  if (subtitle.length) {
    y -= 6;
    for (const line of subtitle) {
      page.drawText(line, { x: MARGIN, y: y - 12, size: 12, font: fonts.regular, color: ON_BAND_SOFT });
      y -= 17;
    }
  }
  y -= 12;
  for (const line of metaLines) {
    page.drawText(line, { x: MARGIN, y: y - 9.5, size: 9.5, font: fonts.regular, color: ON_BAND_MUTED });
    y -= 14;
  }
  writer.y = HEIGHT - height - 34;
}

type PdfInput = {
  content: Content;
  contentHash: string;
  documentId: string;
  versionNumber: number;
  signatures?: PdfSignature[];
  events?: PdfEvent[];
  original?: Uint8Array;
};

async function prepare(pdf: PDFDocument, content: Content): Promise<Fonts> {
  pdf.setTitle(clean(content.title));
  pdf.setAuthor(clean(senderCompany(content)));
  pdf.setCreator("Orbit");
  pdf.setCreationDate(new Date(content.issuedAt));
  pdf.setModificationDate(new Date(content.issuedAt));
  pdf.registerFontkit(fontkit);
  const files = await loadFonts();
  const fonts: Fonts = {
    regular: await pdf.embedFont(files.regular, { subset: true }),
    bold: await pdf.embedFont(files.bold, { subset: true }),
    italic: await pdf.embedFont(files.italic, { subset: true }),
  };
  if (glyphs.size === 0) glyphs = new Set(fonts.regular.getCharacterSet());
  return fonts;
}

async function signingPages(pdf: PDFDocument, writer: Writer, fonts: Fonts, input: PdfInput) {
  await signatures(pdf, writer, fonts, input.content, input.signatures ?? []);
  if (input.events?.length) {
    writer.newPage();
    writer.lines([{ text: "Signing certificate" }], { size: 18, font: fonts.bold, leading: 24 });
    writer.gap(4);
    writer.lines([{ text: `${input.content.title}, reference ${input.documentId}, version ${input.versionNumber}` }], { size: 9.5, color: MUTED });
    writer.lines([{ text: `Content fingerprint (SHA-256): ${input.contentHash}` }], { size: 8.5, color: MUTED });
    writer.gap(10);
    for (const signature of input.signatures ?? []) {
      writer.lines([{ text: `${signature.role === "client" ? "Client" : "Sender"}: ${signature.name}`, bold: true }], { size: 10 });
      writer.lines(
        [
          {
            text: `${signature.email}${signature.title ? `, ${signature.title}` : ""}${signature.company ? `, ${signature.company}` : ""}. ${signature.signatureImage ? "Drawn signature" : `Typed signature "${signature.signatureText}"`}. Signed ${new Date(signature.signedAt).toISOString().replace("T", " ").slice(0, 19)} UTC by ${signature.method === "orbit_login" ? "signing in to Orbit" : "the link sent to their email address"}${signature.ip ? ` from IP ${signature.ip}` : ""}${signature.userAgent ? `, browser ${signature.userAgent}` : ""}.${signature.consent ? ` Agreed to: ${signature.consent}` : ""}`,
          },
        ],
        { size: 9, color: MUTED },
      );
      writer.gap(6);
    }
    writer.gap(6);
    writer.lines([{ text: "Events (UTC)", bold: true }], { size: 10 });
    for (const event of input.events) {
      writer.lines([{ text: `${event.at.replace("T", " ").slice(0, 19)}  ${event.type}${event.who ? `  ${event.who}` : ""}${event.ip ? `  ${event.ip}` : ""}` }], {
        size: 8.5,
        color: INK,
      });
    }
  }
}

async function save(pdf: PDFDocument, options = { useObjectStreams: false }) {
  return Buffer.from(await pdf.save(options));
}

async function renderAgreement(input: PdfInput, doc: string) {
  const { content } = input;
  const pdf = await PDFDocument.load(await renderDocPdf({ title: content.title, content: doc, updatedAt: content.issuedAt }, { pagesOnly: true }));
  const fonts = await prepare(pdf, content);
  await signingPages(pdf, new Writer(pdf, fonts, null), fonts, input);
  numberPages(pdf, fonts.regular, clean(content.title));
  return save(pdf);
}

async function renderOriginal(input: PdfInput, pages: number | undefined) {
  if (!input.original || !pages) throw new Error("An agreement from a PDF needs that PDF and its page count");
  const { content } = input;
  const pdf = await PDFDocument.load(input.original, { updateMetadata: false });
  for (let index = pdf.getPageCount() - 1; index >= pages; index -= 1) pdf.removePage(index);
  const fonts = await prepare(pdf, content);
  await signingPages(pdf, new Writer(pdf, fonts, null), fonts, input);
  for (const page of pdf.getPages().slice(pages)) {
    page.setRotation(degrees(0));
    page.setCropBox(0, 0, WIDTH, HEIGHT);
  }
  numberPages(pdf, fonts.regular, clean(content.title), pages);
  return save(pdf, { useObjectStreams: true });
}

export async function renderPdf(input: PdfInput) {
  const { content } = input;
  if (content.pdf) return renderOriginal(input, content.pdf.pages);
  if (content.doc !== undefined) return renderAgreement(input, content.doc);
  const pdf = await PDFDocument.create();
  const fonts = await prepare(pdf, content);
  const accent = hexColour(bandAccent(content.accent));
  const writer = new Writer(pdf, fonts, `${content.title} · ${senderCompany(content)} · Reference ${input.documentId.slice(0, 8)} v${input.versionNumber}`);
  await band(pdf, writer, fonts, content, accent);
  for (const block of content.blocks) {
    if (block.type === "cover" || block.type === "tab" || block.type === "video" || block.type === "image" || block.type === "embed" || block.type === "booking" || block.type === "steps") continue;
    if (block.type === "documents" && block.items.length === 0) continue;
    if (block.type === "quote" && !block.quote.trim()) continue;
    if (block.type === "team" && !block.people.some((person) => person.name.trim())) continue;
    writer.space(40);
    writer.gap(8);
    if ("heading" in block && block.heading) writer.lines([{ text: block.heading }], { size: 15, font: fonts.bold, leading: 20 });
    writer.gap(4);
    if (block.type === "section") body(writer, fonts, block.body);
    if (block.type === "pricing") {
      if (block.intro) body(writer, fonts, block.intro);
      pricing(writer, fonts, content);
    }
    if (block.type === "documents") {
      if (block.intro) body(writer, fonts, block.intro);
      for (const item of block.items) {
        writer.lines([{ text: `- ${item.title}` }], { size: 10.5 });
        if (item.fingerprint) writer.lines([{ text: `  Fingerprint (SHA-256) ${item.fingerprint}` }], { size: 8, color: MUTED });
      }
    }
    if (block.type === "faq") {
      for (const item of block.items.filter((entry) => entry.question.trim())) {
        writer.lines([{ text: item.question }], { size: 11, font: fonts.bold, leading: 15 });
        body(writer, fonts, item.answer);
        writer.gap(4);
      }
    }
    if (block.type === "quote") {
      writer.lines([{ text: `"${block.quote.trim()}"` }], { size: 12, font: fonts.italic, leading: 17 });
      if (block.name || block.role) writer.lines([{ text: [block.name, block.role].filter(Boolean).join(", ") }], { size: 9.5, color: MUTED });
    }
    if (block.type === "team") {
      for (const person of block.people.filter((entry) => entry.name.trim())) {
        writer.lines([{ text: [person.name, person.role, person.email].filter(Boolean).join(", ") }], { size: 10.5 });
      }
    }
    if (block.type === "terms") {
      body(writer, fonts, block.body);
      if (block.linkUrl) writer.lines([{ text: block.linkLabel || block.linkUrl, href: block.linkUrl }], { size: 10.5 });
    }
  }
  await signingPages(pdf, writer, fonts, input);
  return save(pdf);
}
