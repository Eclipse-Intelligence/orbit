const BEAT_MS = 10_000;
const HEADERS = { "cache-control": "private, no-store", "content-type": "application/json", "x-accel-buffering": "no" };

export async function keptAlive(work: Promise<{ status: number; body: unknown }>, beatMs = BEAT_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([work, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), beatMs)))]).finally(() => clearTimeout(timer));
  if (early) return new Response(JSON.stringify(early.body), { status: early.status, headers: HEADERS });
  const encoder = new TextEncoder();
  let beat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          clearInterval(beat);
        }
      };
      send(" ");
      beat = setInterval(() => send(" "), beatMs);
      const body = await work.then((result) => result.body).catch(() => ({ error: "Couldn't prepare it. Try again." }));
      clearInterval(beat);
      send(JSON.stringify(body));
      try {
        controller.close();
      } catch {}
    },
    cancel() {
      clearInterval(beat);
    },
  });
  return new Response(stream, { status: 200, headers: HEADERS });
}
