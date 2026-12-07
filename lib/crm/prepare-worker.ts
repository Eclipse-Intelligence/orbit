import { draftFollowUpsPass } from "@/lib/crm/call-follow-ups";
import { prepareBriefsPass } from "@/lib/crm/meeting-brief";
import { prepareMorningPass, startMorningPass, STEP_MS, type PrepareFrom } from "@/lib/crm/task-prepare";

type Steps = { briefs: typeof prepareBriefsPass; followUps: typeof draftFollowUpsPass; tasks: typeof prepareMorningPass; start: typeof startMorningPass };

const STEPS: Steps = { briefs: prepareBriefsPass, followUps: draftFollowUpsPass, tasks: prepareMorningPass, start: startMorningPass };

async function attempt<T>(what: string, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    console.error(`${what} failed`, error instanceof Error ? error.message : error);
    return null;
  }
}

export async function runPrepareWorker(options: { deadline: number; from?: PrepareFrom | null }, steps: Steps = STEPS) {
  const { deadline, from = null } = options;
  const full = () => deadline - Date.now() < STEP_MS;
  const next = (start?: { from: PrepareFrom }) => attempt("Starting the next prepare worker", () => steps.start(start));
  if (!from) {
    const briefs = await attempt("Preparing meeting briefs", () => steps.briefs({ deadline }));
    if (briefs?.more) return next();
    if (full()) return next({ from: "follow-ups" });
  }
  if (from !== "tasks") {
    const followUps = await attempt("Drafting call follow-ups", () => steps.followUps({ deadline }));
    if (followUps?.more) return next({ from: "follow-ups" });
    if (full()) return next({ from: "tasks" });
  }
  const tasks = await attempt("Preparing tasks", () => steps.tasks({ deadline }));
  if (tasks?.more) return next({ from: "tasks" });
}
