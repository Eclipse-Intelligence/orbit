"use client";

import { useEffect } from "react";

export default function BookingViewBeacon({ slug }: { slug: string }) {
  useEffect(() => {
    const send = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", send);
      void fetch(`/api/book/${encodeURIComponent(slug)}/view`, { method: "POST", keepalive: true }).catch(() => undefined);
    };
    document.addEventListener("visibilitychange", send);
    send();
    return () => document.removeEventListener("visibilitychange", send);
  }, [slug]);
  return null;
}
