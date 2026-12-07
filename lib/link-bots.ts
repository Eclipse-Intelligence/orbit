const LINK_BOT_PATTERN =
  /(?<!cu)bot|crawler|spider|preview|headless|slurp|facebookexternalhit|whatsapp|curl|wget|python-requests/i;

export function isLinkBot(headerList: Headers) {
  const purpose = (headerList.get("sec-purpose") ?? headerList.get("purpose") ?? "").toLowerCase();
  if (purpose.includes("prefetch") || purpose.includes("preview")) return true;
  const userAgent = headerList.get("user-agent") ?? "";
  return !userAgent || LINK_BOT_PATTERN.test(userAgent);
}
