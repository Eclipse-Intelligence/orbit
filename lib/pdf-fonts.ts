import { readFile } from "node:fs/promises";
import path from "node:path";

const FONT_DIR = path.join(process.cwd(), "lib", "proposals", "fonts");
let fontFiles: Promise<{ regular: Buffer; bold: Buffer; italic: Buffer }> | null = null;

export function loadFonts() {
  fontFiles ??= Promise.all(["Regular", "Bold", "Italic"].map((style) => readFile(path.join(FONT_DIR, `NotoSans-${style}.ttf`))))
    .then(([regular, bold, italic]) => ({ regular, bold, italic }))
    .catch((error: unknown) => {
      fontFiles = null;
      throw error;
    });
  return fontFiles;
}
