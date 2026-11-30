import { MAX_POSTS, type CompanionPost } from "./protocol";

type ResultPost = Extract<CompanionPost, { kind: "result" }>;

type Unnumbered = Exclude<CompanionPost, ResultPost> extends infer Post ? (Post extends CompanionPost ? Omit<Post, "seq"> : never) : never;

type NewPost = Unnumbered | Omit<ResultPost, "seq" | "part" | "parts" | "length">;

export const PART_CHARS = 500_000;
export const BATCH_BYTES = 3_000_000;
export const UNSAVED_STEP = "[Orbit couldn't save this step. The model received it.]";
export const UNSAVED_RESULT = "[Orbit couldn't save this result. The model received it.]";
export const UNSAVED_PART = "\n[Orbit couldn't save part of this result. The model received all of it.]";
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 30_000;

export type OutboxDeps = {
  send: (posts: CompanionPost[]) => Promise<unknown>;
  fatal: (error: unknown) => boolean;
  rejected: (error: unknown) => boolean;
  onFatal: (error: unknown) => void;
  onRejected?: (post: CompanionPost, error: unknown) => void;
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

export function standIn(post: CompanionPost): CompanionPost | null {
  if (post.kind === "step") return { ...post, text: UNSAVED_STEP, calls: post.calls.map((call) => ({ ...call, input: {} })) };
  if (post.kind === "result") {
    const content = post.part === 0 ? UNSAVED_RESULT : UNSAVED_PART;
    return { ...post, content, length: content.length };
  }
  return null;
}

export function createOutbox(deps: OutboxDeps) {
  const queue: CompanionPost[] = [];
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const partChars = deps.partChars ?? PART_CHARS;
  const batchBytes = deps.batchBytes ?? BATCH_BYTES;
  const replaced = new Set<number>();
  let seq = 0;
  let running: Promise<void> | null = null;
  let dead: unknown = null;
  let single = false;

  function take() {
    const batch: CompanionPost[] = [];
    let bytes = 2;
    for (const post of queue) {
      const size = Buffer.byteLength(JSON.stringify(post)) + 1;
      if (batch.length > 0 && (single || batch.length >= MAX_POSTS || bytes + size > batchBytes)) break;
      batch.push(post);
      bytes += size;
    }
    return batch;
  }

  function refuse(post: CompanionPost, error: unknown) {
    deps.onRejected?.(post, error);
    const substitute = replaced.has(post.seq) ? null : standIn(post);
    replaced.add(post.seq);
    if (substitute) queue[0] = substitute;
    else queue.shift();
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
        if (single && batch.length === 1) single = false;
      } catch (error) {
        if (deps.fatal(error)) {
          dead = error;
          queue.length = 0;
          deps.onFatal(error);
          break;
        }
        if (deps.rejected(error)) {
          if (batch.length > 1) single = true;
          else refuse(batch[0], error);
          continue;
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
        parts.forEach((content, part) => queue.push({ ...post, content, part, parts: parts.length, length: post.content.length, seq: ++seq }));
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
