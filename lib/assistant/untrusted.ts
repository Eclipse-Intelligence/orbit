import { createHmac, randomBytes } from "node:crypto";
import { appSecret } from "@/lib/auth/config";

export function untrustedToken() {
  return randomBytes(6).toString("hex");
}

export function messageFence(messageId: string) {
  return createHmac("sha256", appSecret()).update(`untrusted-fence:${messageId}`).digest("hex").slice(0, 12);
}

export function turnFence(rows: readonly { role: string; id: string; steering?: string | null }[], fallbackId: string) {
  const user = rows.filter((row) => row.role === "user" && !row.steering).at(-1) ?? rows.filter((row) => row.role === "user").at(-1);
  return messageFence(user?.id ?? fallbackId);
}

const FORGED_MARKER = /<<\s*(?:\/\s*)?untrusted\b[^>]*>>/gi;
const OUR_MARKER = /<<\/?untrusted-[0-9a-f]{12}>>/g;
const TEXT_KEYS = new Set([
  "text",
  "body",
  "content",
  "snippet",
  "summary",
  "description",
  "notes",
  "transcript",
  "markdown",
  "excerpt",
  "excerpts",
  "passage",
  "passages",
  "preview",
  "highlight",
  "highlights",
  "subject",
  "title",
  "headline",
  "about",
  "comment",
  "comments",
  "answer",
  "reason",
  "detail",
  "details",
  "message",
  "quote",
  "chunk",
  "chunks",
  "guide",
  "index",
  "result",
  "results",
  "posts",
  "keyPoints",
  "actionItems",
  "signature",
]);
const NAME_KEYS = new Set([
  "name",
  "names",
  "fromName",
  "fromNames",
  "senderName",
  "displayName",
  "firstName",
  "lastName",
  "fullName",
  "location",
  "company",
  "companyName",
  "contactName",
  "contactFirstName",
  "contactLastName",
  "contactJobTitle",
  "contactPhone",
  "contactEmail",
  "companyPhone",
  "jobTitle",
  "organizer",
  "organiser",
  "industry",
  "tags",
  "labels",
  "hashtags",
]);
const ORBIT_KEYS = new Set(["notice", "note", "error", "warning", "hint", "href", "url", "link", "id", "type", "kind", "status", "role", "scope", "field", "source", "workspace"]);
const ORBIT_SUFFIX = /(?:Id|Ids|Url|Href|At|Note|Notice)$/;
const LONG_TEXT = 160;
const PLAIN_VALUE = /^(?:https?:\/\/\S+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[\d\s.,:+\-/%£$€]*)$/i;
const ADDRESS_MAX = 320;

function plainValue(text: string) {
  if (PLAIN_VALUE.test(text)) return true;
  if (text.length > ADDRESS_MAX || /\s/.test(text)) return false;
  const at = text.indexOf("@");
  const dot = text.indexOf(".", at + 2);
  return at > 0 && at === text.lastIndexOf("@") && dot !== -1 && dot < text.length - 1;
}

export function fenceText(text: string, token: string) {
  return `<<untrusted-${token}>>${text.replace(FORGED_MARKER, "[marker removed]")}<</untrusted-${token}>>`;
}

export function withoutMarkers<T>(value: T): T {
  if (typeof value === "string") return value.replace(OUR_MARKER, "") as T;
  if (Array.isArray(value)) return value.map((item) => withoutMarkers(item)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, withoutMarkers(item)])) as T;
}

function orbitKey(key: string | null) {
  return key !== null && (ORBIT_KEYS.has(key) || ORBIT_SUFFIX.test(key));
}

function fenced(value: string, key: string | null) {
  const trimmed = value.trim();
  if (!trimmed || orbitKey(key) || plainValue(trimmed)) return false;
  if (key !== null && NAME_KEYS.has(key)) return true;
  if (!/\s/.test(trimmed)) return false;
  return (key !== null && TEXT_KEYS.has(key)) || value.length >= LONG_TEXT;
}

function walk(value: unknown, token: string, key: string | null, own: ReadonlySet<string>): unknown {
  if (typeof value === "string") return fenced(value, key) ? fenceText(value, token) : value;
  if (Array.isArray(value)) return value.map((item) => walk(item, token, key, own));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, item]) => [name, own.has(name) ? item : walk(item, token, name, own)]));
}

export function fenceUntrusted(output: unknown, token: string, own: ReadonlySet<string> = new Set()) {
  return walk(output, token, null, own);
}
