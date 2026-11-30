import type { CompanionPost } from "./protocol";

type ResultPost = Extract<CompanionPost, { kind: "result" }>;

type Unnumbered = Exclude<CompanionPost, ResultPost> extends infer Post ? (Post extends CompanionPost ? Omit<Post, "seq"> : never) : never;

type NewPost = Unnumbered | Omit<ResultPost, "seq" | "part" | "parts">;

export const PART_CHARS = 500_000;
export const BATCH_BYTES = 3_000_000;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 30_000;

export type OutboxDeps = {
  send: (posts: CompanionPost[]) => Promise<unknown>;
  fatal: (error: unknown) => boolean;
  onFatal: (error: unknown) => void;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  partChars?: number;
  batchBytes?: number;
};

function pieces(text: string, size: number) {
  if (text.length <= size) return [text];
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    const code = text.charCodeAt(end - 1);
    if (end < text.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

export function createOutbox(deps: OutboxDeps) {
  const queue: CompanionPost[] = [];
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const partChars = deps.partChars ?? PART_CHARS;
  const batchBytes = deps.batchBytes ?? BATCH_BYTES;
  let seq = 0;
  let running: Promise<void> | null = null;
  let dead: unknown = null;

  function take() {
    const batch: CompanionPost[] = [];
    let bytes = 2;
    for (const post of queue) {
      const size = Buffer.byteLength(JSON.stringify(post)) + 1;
      if (batch.length > 0 && bytes + size > batchBytes) break;
      batch.push(post);
      bytes += size;
    }
    return batch;
  }

  async function loop() {
    let wait = RETRY_FIRST_MS;
    while (queue.length > 0 && !dead) {
      if (deps.signal?.aborted) {
        dead = deps.signal.reason ?? new Error("Stopped.");
        break;
      }
      const batch = take();
      try {
        await deps.send(batch);
        queue.splice(0, batch.length);
        wait = RETRY_FIRST_MS;
      } catch (error) {
        if (deps.fatal(error)) {
          dead = error;
          queue.length = 0;
          deps.onFatal(error);
          break;
        }
        await sleep(wait);
        wait = Math.min(wait * 2, RETRY_MAX_MS);
      }
    }
    running = null;
  }

  function kick() {
    if (!running && queue.length > 0 && !dead) running = loop();
    return running ?? Promise.resolve();
  }

  return {
    push(post: NewPost) {
      if (dead) return;
      if (post.kind === "result") {
        const parts = pieces(post.content, partChars);
        parts.forEach((content, part) => queue.push({ ...post, content, part, parts: parts.length, seq: ++seq }));
      } else {
        queue.push({ ...post, seq: ++seq } as CompanionPost);
      }
      void kick();
    },
    async flush() {
      while (queue.length > 0 && !dead) await kick();
      if (dead) throw dead;
    },
    get pending() {
      return queue.length;
    },
    get seq() {
      return seq;
    },
  };
}

export type Outbox = ReturnType<typeof createOutbox>;
