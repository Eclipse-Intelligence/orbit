import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { CHECK_IN_TOOL, type CompanionDecision, type CompanionPermission, type CompanionWait } from "./protocol";

export type WorkClock = {
  hold: () => void;
  release: () => void;
  elapsed: () => number;
  reset: () => void;
  stop: () => void;
};

export const CLOCK_TICK_MS = 5_000;

export const CLOCK_TICK_MAX_MS = 20_000;

export type ClockOptions = { tickMs?: number; maxTickMs?: number; ticking?: boolean };

export function createWorkClock(now: () => number = () => performance.now(), options: ClockOptions = {}): WorkClock {
  const maxTick = options.maxTickMs ?? CLOCK_TICK_MAX_MS;
  let worked = 0;
  let last = now();
  let holds = 0;
  const advance = () => {
    const at = now();
    const gap = Math.max(0, at - last);
    last = at;
    if (holds === 0) worked += Math.min(gap, maxTick);
  };
  const timer = options.ticking === false ? null : setInterval(advance, options.tickMs ?? CLOCK_TICK_MS);
  timer?.unref?.();
  return {
    hold() {
      advance();
      holds += 1;
    },
    release() {
      advance();
      holds = Math.max(0, holds - 1);
    },
    elapsed() {
      advance();
      return worked;
    },
    reset() {
      advance();
      worked = 0;
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}

export async function holding<T>(clock: WorkClock | undefined, work: () => Promise<T>): Promise<T> {
  clock?.hold();
  try {
    return await work();
  } finally {
    clock?.release();
  }
}

export type CheckInApi = {
  permission: (permission: CompanionPermission) => Promise<CompanionWait>;
  wait: (toolUseId: string) => Promise<CompanionWait>;
};

export type CheckIn = {
  due: () => boolean;
  ask: () => Promise<boolean>;
  pass: () => Promise<boolean>;
};

export function checkInId(jobId: string, session: string, count: number) {
  return `check-in:${session}:${count}@${jobId}`;
}

export function createCheckIn(options: {
  jobId: string;
  afterMs: number | undefined;
  clock: WorkClock;
  ask: (permission: CompanionPermission) => Promise<CompanionDecision | null>;
}): CheckIn {
  let count = 0;
  const session = randomUUID().slice(0, 8);
  let asking: Promise<boolean> | null = null;
  const due = () => typeof options.afterMs === "number" && options.afterMs > 0 && options.clock.elapsed() >= options.afterMs;
  const ask = () => {
    asking ??= (async () => {
      options.clock.hold();
      try {
        count += 1;
        const decision = await options.ask({
          toolUseId: checkInId(options.jobId, session, count),
          toolName: CHECK_IN_TOOL,
          input: {},
          granted: [],
          orbit: false,
          subagent: false,
        });
        const carryOn = decision?.behavior === "allow";
        if (carryOn) options.clock.reset();
        return carryOn;
      } finally {
        options.clock.release();
        asking = null;
      }
    })();
    return asking;
  };
  return {
    due,
    ask,
    pass: async () => (asking ? asking : due() ? ask() : true),
  };
}

export const STOPPED_IN_ORBIT = "Stopped in Orbit.";

export class StoppedInOrbit extends Error {
  constructor() {
    super(STOPPED_IN_ORBIT);
  }
}

export function stopIfStopped(signal: AbortSignal) {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Stopped.");
}

export const TIMER_MAX_MS = 2 ** 31 - 1;

export const CHECK_IN_HOOK_SECONDS = 14 * 24 * 60 * 60;

export const CHECK_IN_WAIT_MS = (CHECK_IN_HOOK_SECONDS - 60 * 60) * 1_000;

export const CHECK_IN_UNANSWERED = "Nobody answered whether to carry on for two weeks, so Orbit Agent stopped.";

export const CARRY_ON = "The user chose to carry on. Continue with the task from where you stopped.";

export function beforeDeadline<T>(work: Promise<T>, ms: number, onLate: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onLate()), Math.min(ms, TIMER_MAX_MS));
  });
  return Promise.race([work, late]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
