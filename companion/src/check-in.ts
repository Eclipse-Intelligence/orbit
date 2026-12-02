import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { CHECK_IN_TOOL, type CompanionDecision, type CompanionPermission, type CompanionWait } from "./protocol";

export type WorkClock = {
  hold: () => void;
  release: () => void;
  elapsed: () => number;
  reset: () => void;
};

export function createWorkClock(now: () => number = () => performance.now()): WorkClock {
  let worked = 0;
  let since: number | null = now();
  let holds = 0;
  return {
    hold() {
      holds += 1;
      if (holds === 1 && since !== null) {
        worked += now() - since;
        since = null;
      }
    },
    release() {
      if (holds === 0) return;
      holds -= 1;
      if (holds === 0) since = now();
    },
    elapsed() {
      return worked + (since === null ? 0 : now() - since);
    },
    reset() {
      worked = 0;
      since = holds > 0 ? null : now();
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

export const CHECK_IN_HOOK_SECONDS = 30 * 24 * 60 * 60;

export const CARRY_ON = "The user chose to carry on. Continue with the task from where you stopped.";
