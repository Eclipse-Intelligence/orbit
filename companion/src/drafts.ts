export type Drafts = { set: (text: string) => void; settle: () => Promise<void>; stop: () => void };

export function createDrafts(deps: { send: (text: string) => Promise<unknown>; everyMs: number; stopped: () => boolean }): Drafts {
  let pending: string | null = null;
  let sending: Promise<void> | null = null;
  let waiting: ReturnType<typeof setTimeout> | null = null;
  let lastSent = 0;
  const clearWaiting = () => {
    if (waiting) clearTimeout(waiting);
    waiting = null;
  };
  const flush = () => {
    if (sending || waiting || pending === null || deps.stopped()) return;
    const wait = deps.everyMs - (Date.now() - lastSent);
    if (wait > 0) {
      waiting = setTimeout(() => {
        waiting = null;
        flush();
      }, wait);
      return;
    }
    const text = pending;
    pending = null;
    lastSent = Date.now();
    sending = deps
      .send(text)
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        sending = null;
        flush();
      });
  };
  return {
    set(text) {
      pending = text;
      flush();
    },
    async settle() {
      pending = null;
      clearWaiting();
      await sending;
    },
    stop() {
      pending = null;
      clearWaiting();
    },
  };
}
