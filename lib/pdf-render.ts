const CANVAS_PIXELS_MAX = 16_000_000;

export const PDF_INCOMPLETE = "Some of this PDF can't be shown here. Download it to read it all.";

export type PdfPicture = { image: Blob; width: number; height: number };

function drawingFiles(): Record<string, URL> {
  return {
    "jbig2.wasm": new URL("pdfjs-dist/wasm/jbig2.wasm", import.meta.url),
    "openjpeg.wasm": new URL("pdfjs-dist/wasm/openjpeg.wasm", import.meta.url),
    "FoxitSymbol.pfb": new URL("pdfjs-dist/standard_fonts/FoxitSymbol.pfb", import.meta.url),
    "FoxitDingbats.pfb": new URL("pdfjs-dist/standard_fonts/FoxitDingbats.pfb", import.meta.url),
  };
}

export async function renderPdf(data: ArrayBuffer, options: { width: number; pages?: number; live: () => boolean; onPage: (page: PdfPicture) => void }): Promise<{ complete: boolean }> {
  const { getDocument, GlobalWorkerOptions } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url).href;
  const files = drawingFiles();
  let complete = true;

  class DrawingFiles {
    async fetch({ filename }: { filename: string }) {
      const url = Object.hasOwn(files, filename) ? files[filename] : null;
      const response = url ? await fetch(url).catch(() => null) : null;
      if (response?.ok) return new Uint8Array(await response.arrayBuffer());
      complete = false;
      throw new Error(`Couldn't load ${filename} to draw a PDF.`);
    }
  }

  const task = getDocument({ data: new Uint8Array(data), useSystemFonts: true, useWorkerFetch: false, BinaryDataFactory: DrawingFiles });
  try {
    const pdf = await task.promise;
    const density = Math.min(window.devicePixelRatio || 1, 2);
    const last = Math.min(options.pages ?? pdf.numPages, pdf.numPages);
    for (let number = 1; number <= last && options.live(); number += 1) {
      const page = await pdf.getPage(number);
      const natural = page.getViewport({ scale: 1 });
      const scale = Math.min((options.width * density) / natural.width, Math.sqrt(CANVAS_PIXELS_MAX / (natural.width * natural.height)));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const canvasContext = canvas.getContext("2d");
      if (!canvasContext) throw new Error("This device couldn't draw the PDF.");
      await page.render({ canvas, canvasContext, viewport }).promise;
      const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      const { width, height } = canvas;
      canvas.width = 0;
      canvas.height = 0;
      page.cleanup();
      if (!image) throw new Error("This device couldn't draw the PDF.");
      if (options.live()) options.onPage({ image, width, height });
    }
    return { complete };
  } finally {
    await task.destroy();
  }
}
