"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import CheckIcon from "@/public/assets/images/assistant/check.svg";
import CopyIcon from "@/public/assets/images/assistant/copy.svg";

export default function CopyIconButton({ text, label = "Copy", className }: { text: () => string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text());
      setCopied(true);
    } catch {}
  }

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      className={cn(
        "text-subtle hover:text-foreground focus-visible:ring-ring/60 ease-power3-out flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors duration-150 outline-none hover:bg-white/5 focus-visible:ring-2",
        className,
      )}
    >
      {copied ? <CheckIcon aria-hidden className="text-soft size-3.5" /> : <CopyIcon aria-hidden className="size-3.5" />}
    </button>
  );
}
