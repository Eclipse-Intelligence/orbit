import { prepareBriefsPass } from "@/lib/crm/meeting-brief";
import { prepareMorningPass, startMorningPass, STEP_MS } from "@/lib/crm/task-prepare";

type Steps = { briefs: typeof prepareBriefsPass; tasks: typeof prepareMorningPass; start: typeof startMorningPass };

const STEPS: Steps = { briefs: prepareBriefsPass, tasks: prepareMorningPass, start: startMorningPass };

async function attempt<T>(what: string, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    console.error(`${what} failed`, error instanceof Error ? error.message : error);
    return null;
  }
}

export async function runPrepareWorker(options: { deadline: number; tasksOnly?: boolean }, steps: Steps = STEPS) {
  const { deadline, tasksOnly = false } = options;
  const briefs = tasksOnly ? null : await attempt("Preparing meeting briefs", () => steps.briefs({ deadline }));
  const noRoom = !tasksOnly && deadline - Date.now() < STEP_MS;
  const tasks = await attempt("Preparing tasks", () => steps.tasks({ deadline }));
  if (briefs?.more) await attempt("Starting the next prepare worker", () => steps.start());
  else if (noRoom || tasks?.more) await attempt("Starting the next prepare worker", () => steps.start({ tasksOnly: true }));
}
