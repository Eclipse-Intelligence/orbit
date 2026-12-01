import { ShownError, notSetUp } from "@/lib/crm/errors";
import { MEDIA_TYPES } from "@/lib/media-types";
import { logUpstream } from "@/lib/upstream";

export { MEDIA_TYPES };
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
export const KNOWLEDGE_MAX_BYTES = 50 * 1024 * 1024;
export const MEDIA_MAX_BYTES = 10 * 1024 * 1024;

const BUCKETS: Record<"attachments" | "knowledge" | "media", { id: string; limit: number; public: boolean; types?: string[] }> = {
  attachments: { id: "email-attachments", limit: ATTACHMENT_MAX_BYTES, public: false },
  knowledge: { id: "knowledge", limit: KNOWLEDGE_MAX_BYTES, public: false },
  media: { id: "proposal-media", limit: MEDIA_MAX_BYTES, public: true, types: MEDIA_TYPES },
};

export type Bucket = keyof typeof BUCKETS;

export function chatFileKey(id: string) {
  return `chat/${id}`;
}

export class StorageError extends ShownError {}

function baseUrl() {
  return process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "") || null;
}

function secretKey() {
  return process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || process.env.SUPABASE_SECRET_KEY?.trim() || null;
}

export function storageConfigured() {
  return Boolean(baseUrl() && secretKey());
}

function headers(extra: Record<string, string> = {}) {
  const key = secretKey();
  if (!key) throw new StorageError(notSetUp("file storage", "SUPABASE_SERVICE_ROLE_KEY"));
  return { apikey: key, ...(key.startsWith("eyJ") ? { authorization: `Bearer ${key}` } : {}), ...extra };
}

function endpoint(path: string) {
  const base = baseUrl();
  if (!base) throw new StorageError(notSetUp("file storage", "NEXT_PUBLIC_SUPABASE_URL"));
  return `${base}/storage/v1${path}`;
}

async function failure(response: Response, action: string) {
  logUpstream("Supabase Storage", response.status, await response.text().catch(() => ""));
  return new StorageError(`Couldn't ${action}. Try again.`);
}

const bucketsReady = new Map<Bucket, Promise<void>>();

async function ensureBucket(bucket: Bucket, fetchImpl: typeof fetch) {
  const { id, limit, public: open, types } = BUCKETS[bucket];
  const settings = { public: open, file_size_limit: limit, ...(types ? { allowed_mime_types: types } : {}) };
  const response = await fetchImpl(endpoint("/bucket"), {
    method: "POST",
    headers: headers({ "content-type": "application/json" }),
    body: JSON.stringify({ id, name: id, ...settings }),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.ok) return;
  const text = await response.text().catch(() => "");
  if (response.status !== 409 && !/already exists|Duplicate/i.test(text)) {
    logUpstream("Supabase Storage", response.status, text);
    throw new StorageError("Couldn't prepare file storage. Try again.");
  }
  if (!types) return;
  const updated = await fetchImpl(endpoint(`/bucket/${id}`), {
    method: "PUT",
    headers: headers({ "content-type": "application/json" }),
    body: JSON.stringify(settings),
    signal: AbortSignal.timeout(15_000),
  });
  if (!updated.ok) {
    logUpstream("Supabase Storage", updated.status, await updated.text().catch(() => ""));
    throw new StorageError("Couldn't prepare file storage. Try again.");
  }
}

export function resetStorageBucketCache() {
  bucketsReady.clear();
}

async function bucketReady(bucket: Bucket, fetchImpl: typeof fetch) {
  let ready = bucketsReady.get(bucket);
  if (!ready) {
    ready = ensureBucket(bucket, fetchImpl).catch((error) => {
      bucketsReady.delete(bucket);
      throw error;
    });
    bucketsReady.set(bucket, ready);
  }
  await ready;
}

export async function putObject(path: string, bytes: Uint8Array, contentType: string, fetchImpl: typeof fetch = fetch, bucket: Bucket = "attachments") {
  await bucketReady(bucket, fetchImpl);
  const response = await fetchImpl(endpoint(`/object/${BUCKETS[bucket].id}/${path}`), {
    method: "POST",
    headers: headers({ "content-type": contentType, "x-upsert": "false" }),
    body: new Blob([bytes as BlobPart], { type: contentType }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw await failure(response, "store the file");
}

export async function signedUploadUrl(path: string, fetchImpl: typeof fetch = fetch, bucket: Bucket = "attachments") {
  await bucketReady(bucket, fetchImpl);
  const response = await fetchImpl(endpoint(`/object/upload/sign/${BUCKETS[bucket].id}/${path}`), {
    method: "POST",
    headers: headers({ "content-type": "application/json" }),
    body: "{}",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw await failure(response, "prepare the upload");
  const body = (await response.json()) as { url?: string };
  if (!body.url) throw new StorageError("Couldn't prepare the upload.");
  return endpoint(body.url);
}

export async function readObject(path: string, fetchImpl: typeof fetch = fetch, bucket: Bucket = "attachments") {
  const response = await fetchImpl(endpoint(`/object/${BUCKETS[bucket].id}/${path}`), {
    headers: headers(),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw await failure(response, "read the attachment");
  return new Uint8Array(await response.arrayBuffer());
}

export const REMOVE_TIMEOUT_MS = 15_000;
export const REMOVE_IN_TRANSACTION_MS = 4_000;

export async function removeObjects(paths: string[], fetchImpl: typeof fetch = fetch, bucket: Bucket = "attachments", options: { timeoutMs?: number } = {}) {
  if (paths.length === 0) return;
  const response = await fetchImpl(endpoint(`/object/${BUCKETS[bucket].id}`), {
    method: "DELETE",
    headers: headers({ "content-type": "application/json" }),
    body: JSON.stringify({ prefixes: paths }),
    signal: AbortSignal.timeout(options.timeoutMs ?? REMOVE_TIMEOUT_MS),
  });
  if (!response.ok) throw await failure(response, "remove the attachments");
}

export type StoredObject = { contentType: string | null; size: number | null };

export async function objectExists(path: string, fetchImpl: typeof fetch = fetch, bucket: Bucket = "attachments"): Promise<StoredObject | null> {
  const response = await fetchImpl(endpoint(`/object/${BUCKETS[bucket].id}/${path}`), {
    method: "HEAD",
    headers: headers(),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 400 || response.status === 404) return null;
  if (!response.ok) throw await failure(response, "check the file");
  const length = Number.parseInt(response.headers.get("content-length") ?? "", 10);
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || null;
  return { contentType: type, size: Number.isFinite(length) ? length : null };
}

export async function signedDownloadUrl(path: string, options: { download?: string; expiresIn?: number } = {}, fetchImpl: typeof fetch = fetch, bucket: Bucket = "attachments") {
  const response = await fetchImpl(endpoint(`/object/sign/${BUCKETS[bucket].id}/${path}`), {
    method: "POST",
    headers: headers({ "content-type": "application/json" }),
    body: JSON.stringify({ expiresIn: options.expiresIn ?? 60 }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw await failure(response, "open the file");
  const body = (await response.json()) as { signedURL?: string; signedUrl?: string };
  const signed = body.signedURL ?? body.signedUrl;
  if (!signed) throw new StorageError("Couldn't open the file. Try again.");
  const url = new URL(endpoint(signed));
  if (options.download !== undefined) url.searchParams.set("download", options.download);
  return url.toString();
}

export function bucketForId(id: string): Bucket | null {
  return (Object.keys(BUCKETS) as Bucket[]).find((key) => BUCKETS[key].id === id) ?? null;
}

export function publicObjectUrl(path: string, bucket: Bucket = "media") {
  return endpoint(`/object/public/${BUCKETS[bucket].id}/${path}`);
}
