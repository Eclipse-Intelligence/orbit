import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { CompanionImage } from "./protocol";

const run = promisify(execFile);

export const SENDABLE = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
export const IMAGE_MAX_BYTES = 3_750_000;
const LONG_EDGE = "2048";

export type ImageBlock = { type: "image"; source: { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string } };
export type TextBlock = { type: "text"; text: string };

export type ConvertImage = (input: string, output: string) => Promise<void>;

export const sipsConvert: ConvertImage = async (input, output) => {
  await run("/usr/bin/sips", ["-s", "format", "jpeg", "-Z", LONG_EDGE, input, "--out", output], { timeout: 60_000 });
};

function noteName(name: string) {
  return name.replace(/[[\]\r\n]+/g, " ").trim() || "file";
}

function safeName(name: string) {
  return basename(name).replace(/[^\w.-]+/g, "_").slice(0, 120) || "image";
}

type Saved = { saved: string; bytes: Buffer; files: string };

async function download(image: CompanionImage, folder: string, fetchImpl?: typeof fetch): Promise<Saved | null> {
  const files = join(folder, "files");
  await mkdir(files, { recursive: true, mode: 0o700 });
  const saved = join(files, `${image.fileId}-${safeName(image.name)}`);
  try {
    const response = await (fetchImpl ?? fetch)(image.url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(String(response.status));
    const bytes = Buffer.from(await response.arrayBuffer());
    await writeFile(saved, bytes, { mode: 0o600 });
    return { saved, bytes, files };
  } catch {
    return null;
  }
}

function converter(convert: ConvertImage | null | undefined) {
  return convert === undefined ? (process.platform === "darwin" ? sipsConvert : null) : convert;
}

async function asJpeg(image: CompanionImage, saved: Saved, convert: ConvertImage | null): Promise<{ path: string; bytes: Buffer } | null> {
  if (!convert) return null;
  const folder = join(saved.files, "converted");
  const output = join(folder, `${image.fileId}-${safeName(image.name).replace(/\.[^.]*$/, "")}.jpg`);
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await convert(saved.saved, output);
    return { path: output, bytes: await readFile(output) };
  } catch {
    await rm(output, { force: true });
    return null;
  }
}

const notDownloaded = (image: CompanionImage): TextBlock => ({ type: "text", text: `[Orbit note: the image ${noteName(image.name)} couldn't be downloaded.]` });

export async function imageBlock(
  image: CompanionImage,
  folder: string,
  deps: { fetchImpl?: typeof fetch; convert?: ConvertImage | null } = {},
): Promise<ImageBlock | TextBlock> {
  const saved = await download(image, folder, deps.fetchImpl);
  if (!saved) return notDownloaded(image);
  const type = image.mediaType.toLowerCase();
  if (SENDABLE.has(type) && saved.bytes.byteLength <= IMAGE_MAX_BYTES) {
    return { type: "image", source: { type: "base64", media_type: type as ImageBlock["source"]["media_type"], data: saved.bytes.toString("base64") } };
  }
  const converted = await asJpeg(image, saved, converter(deps.convert));
  if (converted && converted.bytes.byteLength <= IMAGE_MAX_BYTES) return { type: "image", source: { type: "base64", media_type: "image/jpeg", data: converted.bytes.toString("base64") } };
  return { type: "text", text: `[Orbit note: the image ${noteName(image.name)} is saved at ${saved.saved}. Open it with the Read tool to see it.]` };
}

export async function savedFile(file: CompanionImage, folder: string, deps: { fetchImpl?: typeof fetch; codex?: boolean } = {}): Promise<TextBlock> {
  const saved = await download(file, folder, deps.fetchImpl);
  const name = noteName(file.name);
  if (!saved) return { type: "text", text: `[Orbit note: the file ${name} couldn't be downloaded. Read its text with read_chat_file and file id ${file.fileId}.]` };
  const open = deps.codex ? "Open it from that path to see all of it." : "Open it with the Read tool to see all of it.";
  return {
    type: "text",
    text: `[Orbit note: the whole file ${name} is saved on this Mac at ${saved.saved}. ${open} For a Word, PowerPoint or Excel file, read_chat_file with file id ${file.fileId} gives its text.]`,
  };
}

export type LocalImage = { type: "localImage"; path: string };

export async function imageFile(
  image: CompanionImage,
  folder: string,
  deps: { fetchImpl?: typeof fetch; convert?: ConvertImage | null } = {},
): Promise<LocalImage | TextBlock> {
  const saved = await download(image, folder, deps.fetchImpl);
  if (!saved) return notDownloaded(image);
  if (SENDABLE.has(image.mediaType.toLowerCase())) return { type: "localImage", path: saved.saved };
  const converted = await asJpeg(image, saved, converter(deps.convert));
  if (converted) return { type: "localImage", path: converted.path };
  return { type: "text", text: `[Orbit note: the image ${noteName(image.name)} is saved at ${saved.saved}.]` };
}
