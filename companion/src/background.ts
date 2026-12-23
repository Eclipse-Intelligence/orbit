import {
  BACKGROUND_STATUS_MAX,
  BACKGROUND_TASKS_MAX,
  BACKGROUND_TEXT_MAX,
  type BackgroundTask,
  type BackgroundTaskType,
  type BackgroundWork,
} from "./protocol";

export const BACKGROUND_POST_MS = 3_000;
export const OUTPUT_EVERY_MS = 15_000;

const ESCAPES =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|[\u0000-\u0008\u000b-\u001f\u007f]/g;

export function lastLine(output: string, max = BACKGROUND_STATUS_MAX) {
  const lines = output
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(ESCAPES, "").trim())
    .filter(Boolean);
  const last = lines.at(-1) ?? null;
  return last ? clip(last, max) : null;
}

function clip(text: string, max: number) {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export function taskType(raw: unknown): BackgroundTaskType {
  if (raw === "local_agent" || raw === "subagent" || raw === "remote_agent")
    return "agent";
  if (raw === "local_bash" || raw === "shell") return "command";
  return "other";
}

type Live = {
  task_id: string;
  task_type?: string;
  description?: string;
  ambient?: boolean;
};

type Known = {
  type: BackgroundTaskType;
  description: string;
  status: string | null;
  steps: number | null;
  startedAt: string;
};

export type ReadOutput = (
  taskId: string,
) => Promise<{ output: string } | undefined>;

export type BackgroundDeps = {
  post: (work: BackgroundWork) => void;
  replying: () => boolean;
  onChange?: (size: number) => void;
  readOutput?: ReadOutput | null;
  postEveryMs?: number;
  outputEveryMs?: number;
  now?: () => number;
};

export function createBackground(deps: BackgroundDeps) {
  const now = deps.now ?? Date.now;
  const known = new Map<string, Known>();
  const live = new Set<string>();
  let sent = "";
  let sentAt = 0;
  let wanted: ReturnType<typeof setTimeout> | null = null;
  let reading = false;
  let stopped = false;
  let seen = false;

  const entry = (id: string): Known => {
    let found = known.get(id);
    if (!found) {
      found = {
        type: "other",
        description: "",
        status: null,
        steps: null,
        startedAt: new Date(now()).toISOString(),
      };
      known.set(id, found);
    }
    return found;
  };

  const tasks = (): BackgroundTask[] =>
    [...live].slice(0, BACKGROUND_TASKS_MAX).map((id) => {
      const task = entry(id);
      return {
        id,
        type: task.type,
        description: task.description,
        status: task.status,
        steps: task.type === "agent" ? task.steps : null,
        startedAt: task.startedAt,
      };
    });

  const send = () => {
    if (wanted) clearTimeout(wanted);
    wanted = null;
    if (stopped) return;
    const work: BackgroundWork = { tasks: tasks(), replying: deps.replying() };
    const text = JSON.stringify(work);
    if (text === sent || (work.tasks.length === 0 && !sent)) return;
    sent = work.tasks.length === 0 ? "" : text;
    sentAt = now();
    deps.post(work);
  };

  const changed = () => {
    if (stopped) return;
    const wait = (deps.postEveryMs ?? BACKGROUND_POST_MS) - (now() - sentAt);
    if (wait <= 0) send();
    else wanted ??= setTimeout(send, wait);
  };

  const membership = () => {
    deps.onChange?.(live.size);
    changed();
  };

  const readCommands = async () => {
    if (reading || stopped || !deps.readOutput) return;
    reading = true;
    try {
      for (const id of [...live]) {
        const task = known.get(id);
        if (task?.type !== "command") continue;
        const read = await deps.readOutput(id).catch(() => undefined);
        if (stopped || !live.has(id) || typeof read?.output !== "string")
          continue;
        const line = lastLine(read.output);
        if (line && line !== task.status) {
          task.status = line;
          changed();
        }
      }
    } finally {
      reading = false;
    }
  };

  const reader = deps.readOutput
    ? setInterval(
        () => void readCommands(),
        deps.outputEveryMs ?? OUTPUT_EVERY_MS,
      )
    : null;

  return {
    replace(list: Live[]) {
      live.clear();
      for (const task of list) {
        if (!task || typeof task.task_id !== "string" || task.ambient === true)
          continue;
        const found = entry(task.task_id);
        found.type = taskType(task.task_type);
        if (typeof task.description === "string" && task.description.trim())
          found.description = clip(task.description, BACKGROUND_TEXT_MAX);
        live.add(task.task_id);
      }
      if (live.size > 0) seen = true;
      membership();
    },
    started(message: {
      task_id: string;
      task_type?: string;
      description?: string;
      ambient?: boolean;
    }) {
      if (message.ambient === true) return;
      const found = entry(message.task_id);
      if (message.task_type) found.type = taskType(message.task_type);
      if (typeof message.description === "string" && message.description.trim())
        found.description = clip(message.description, BACKGROUND_TEXT_MAX);
      if (live.has(message.task_id)) changed();
    },
    progress(message: {
      task_id: string;
      description?: string;
      summary?: string;
      usage?: { tool_uses?: number };
      last_tool_name?: string;
    }) {
      const found = entry(message.task_id);
      if (typeof message.summary === "string" && message.summary.trim())
        found.status = clip(message.summary, BACKGROUND_STATUS_MAX);
      if (
        typeof message.usage?.tool_uses === "number" &&
        Number.isFinite(message.usage.tool_uses)
      )
        found.steps = Math.max(0, Math.floor(message.usage.tool_uses));
      if (
        !found.description &&
        typeof message.description === "string" &&
        message.description.trim()
      )
        found.description = clip(message.description, BACKGROUND_TEXT_MAX);
      if (live.has(message.task_id)) changed();
    },
    ended(taskId: string) {
      if (!live.delete(taskId)) return;
      membership();
    },
    touch: changed,
    flush: send,
    get size() {
      return live.size;
    },
    get seen() {
      return seen;
    },
    stop() {
      stopped = true;
      if (wanted) clearTimeout(wanted);
      if (reader) clearInterval(reader);
      wanted = null;
    },
  };
}

export type Background = ReturnType<typeof createBackground>;
