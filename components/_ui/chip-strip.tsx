"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export default function ChipStrip({ label, role = "toolbar", children }: { label: string; role?: "toolbar" | "navigation"; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [end, setEnd] = useState(true);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setEnd(element.scrollLeft + element.clientWidth >= element.scrollWidth - 2);
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      element.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, []);

  return (
    <div
      ref={ref}
      role={role}
      aria-label={label}
      className={cn(
        "-mx-4 flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0",
        !end && "[mask-image:linear-gradient(to_right,black_85%,transparent)] sm:[mask-image:none]",
      )}
    >
      {children}
    </div>
  );
}
