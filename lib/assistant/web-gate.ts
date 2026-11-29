const OUTSIDE_SOURCE = /^(?:meta_lead_ad|meta lead ad)$/i;
const FORWARDED_START = "[Forwarded material starts.";
const FORWARDED_END = "[Forwarded material ends.]";

export function isLeadSource(source: unknown) {
  return typeof source === "string" && OUTSIDE_SOURCE.test(source.trim());
}

export function ownText(content: string) {
  const start = content.indexOf(FORWARDED_START);
  if (start === -1) return { own: content, forwarded: false };
  const end = content.indexOf(FORWARDED_END, start);
  return { own: `${content.slice(0, start)}${end === -1 ? "" : content.slice(end + FORWARDED_END.length)}`, forwarded: true };
}
