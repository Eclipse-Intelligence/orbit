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

function safeName(name: string) {
  return basename(name).replace(/[^\w.-]+/g, "_").slice(0, 120) || "image";
}

export async function imageBlock(
  image: CompanionImage,
  folder: string,
  deps: { fetchImpl?: typeof fetch; convert?: ConvertImage | null } = {},
): Promise<ImageBlock | TextBlock> {
  const files = join(folder, "files");
  await mkdir(files, { recursive: true, mode: 0o700 });
  const saved = join(files, `${image.fileId}-${safeName(image.name)}`);
  let bytes: Buffer;
  try {
    const response = await (deps.fetchImpl ?? fetch)(image.url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(String(response.status));
    bytes = Buffer.from(await response.arrayBuffer());
    await writeFile(saved, bytes, { mode: 0o600 });
  } catch {
    return { type: "text", text: `[Orbit note: the image ${image.name} couldn't be downloaded.]` };
  }
  const type = image.mediaType.toLowerCase();
  if (SENDABLE.has(type) && bytes.byteLength <= IMAGE_MAX_BYTES) {
    return { type: "image", source: { type: "base64", media_type: type as ImageBlock["source"]["media_type"], data: bytes.toString("base64") } };
  }
  const convert = deps.convert === undefined ? (process.platform === "darwin" ? sipsConvert : null) : deps.convert;
  if (convert) {
    const output = join(files, `${image.fileId}-${safeName(image.name).replace(/\.[^.]*$/, "")}.jpg`);
    try {
      await convert(saved, output);
      const converted = await readFile(output);
      if (converted.byteLength <= IMAGE_MAX_BYTES) return { type: "image", source: { type: "base64", media_type: "image/jpeg", data: converted.toString("base64") } };
    } catch {
      await rm(output, { force: true });
    }
  }
  return { type: "text", text: `[Orbit note: the image ${image.name} is saved at ${saved}. Open it with the Read tool to see it.]` };
}
