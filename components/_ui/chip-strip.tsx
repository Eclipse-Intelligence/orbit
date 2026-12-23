"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export default function ChipStrip({ label, role = "toolbar", current, className, children }: { label: string; role?: "toolbar" | "navigation"; current?: string; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [end, setEnd] = useState(true);
  const shown = useRef(current);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setEnd(element.scrollLeft + element.clientWidth >= element.scrollWidth - 2);
    measure();
    const current = element.querySelector<HTMLElement>('[aria-current="page"]');
    if (current && element.scrollWidth > element.clientWidth) element.scrollLeft = Math.max(0, current.offsetLeft - element.offsetLeft - 16);
    element.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      element.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    if (shown.current === current) return;
    shown.current = current;
    const element = ref.current;
    const chip = element?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!element || !chip) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollTo({
      left: chip.offsetLeft - element.offsetLeft - (element.clientWidth - chip.offsetWidth) / 2,
      behavior: still ? "auto" : "smooth",
    });
  }, [current]);

  return (
    <div
      ref={ref}
      role={role}
      aria-label={label}
      className={cn(
        "-mx-4 flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0",
        className,
        !end && "[mask-image:linear-gradient(to_right,black_85%,transparent)] sm:[mask-image:none]",
      )}
    >
      {children}
    </div>
  );
}
