"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import { PDF_INCOMPLETE, renderPdf } from "@/lib/pdf-render";

const RENDER_WIDTH = 800;
const FAILED = "Couldn't show the PDF. Reload to try again.";
const PAGE_CLASS = "w-full rounded-sm bg-white shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_4px_14px_rgba(0,0,0,0.05)]";

type Page = { src: string; width: number; height: number };
type Drawn = { pages: Page[]; done: boolean; message: string | null };

function Pages({ url, count }: { url: string; count?: number }) {
  const [drawn, setDrawn] = useState<Drawn>({ pages: [], done: false, message: null });

  useEffect(() => {
    let live = true;
    const urls: string[] = [];
    (async () => {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error(`The PDF answered ${response.status}`);
      const { complete } = await renderPdf(await response.arrayBuffer(), {
        width: RENDER_WIDTH,
        pages: count,
        live: () => live,
        onPage: ({ image, width, height }) => {
          const src = URL.createObjectURL(image);
          urls.push(src);
          setDrawn((current) => ({ ...current, pages: [...current.pages, { src, width, height }] }));
        },
      });
      if (live) setDrawn((current) => ({ ...current, done: true, message: complete ? null : PDF_INCOMPLETE }));
    })().catch((error: unknown) => {
      if (!live) return;
      console.error("Showing a PDF failed", error);
      setDrawn((current) => ({ ...current, done: true, message: FAILED }));
    });
    return () => {
      live = false;
      urls.forEach((src) => URL.revokeObjectURL(src));
    };
  }, [url, count]);

  const waiting = drawn.done ? 0 : Math.max(1, (count ?? 1) - drawn.pages.length);
  return (
    <div className="flex flex-col gap-4" aria-busy={!drawn.done}>
      {drawn.message && (
        <p role="alert" className="doc-body text-[#c2410c]">
          {drawn.message}
        </p>
      )}
      {drawn.pages.map((page, index) => (
        <Image key={page.src} src={page.src} alt={`Page ${index + 1}`} width={page.width} height={page.height} unoptimized className={`${PAGE_CLASS} h-auto`} />
      ))}
      {!drawn.done && (
        <p role="status" className="sr-only">
          Opening the PDF…
        </p>
      )}
      {Array.from({ length: waiting }, (_, index) => (
        <div key={index} aria-hidden className={`${PAGE_CLASS} aspect-[1/1.414] animate-pulse`} />
      ))}
    </div>
  );
}

export default function PdfPages({ url, pages }: { url: string; pages?: number }) {
  return <Pages key={`${url} ${pages ?? ""}`} url={url} count={pages} />;
}
