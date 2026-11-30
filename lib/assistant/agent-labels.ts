const LABELS: Record<string, string> = {
  Bash: "Running a command",
  BashOutput: "Reading command output",
  KillShell: "Stopping a command",
  Read: "Reading a file",
  Write: "Writing a file",
  Edit: "Editing a file",
  MultiEdit: "Editing a file",
  NotebookEdit: "Editing a notebook",
  Glob: "Finding files",
  Grep: "Searching files",
  LS: "Listing files",
  WebSearch: "Searching the web",
  WebFetch: "Reading a web page",
  Agent: "Running a subagent",
  Task: "Running a subagent",
  TodoWrite: "Updating the to-do list",
  ToolSearch: "Finding tools",
  Skill: "Using a skill",
  AskUserQuestion: "Asking you",
  ExitPlanMode: "Sharing a plan",
  EnterPlanMode: "Planning",
};

const DETAIL_KEYS: Record<string, string> = {
  Bash: "command",
  Read: "file_path",
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
  Glob: "pattern",
  Grep: "pattern",
  LS: "path",
  WebSearch: "query",
  WebFetch: "url",
  Agent: "description",
  Task: "description",
  Skill: "skill",
};

function oneLine(text: string, max = 120) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

export function agentToolDetail(name: string, input: Record<string, unknown>) {
  const key = DETAIL_KEYS[name];
  const value = key ? input[key] : undefined;
  return typeof value === "string" && value.trim() ? oneLine(value) : null;
}

export function agentToolLabel(name: string, input: Record<string, unknown> = {}) {
  const server = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  const base = LABELS[name] ?? (server ? `${server[1]}: ${server[2]}` : name);
  const detail = agentToolDetail(name, input);
  return detail ? `${base}: ${detail}` : base;
}

export function agentToolLines(name: string, input: Record<string, unknown>) {
  if (name === "Bash" && typeof input.command === "string") {
    return [input.command, typeof input.description === "string" ? input.description : ""].filter(Boolean);
  }
  if ((name === "Write" || name === "Edit" || name === "MultiEdit") && typeof input.file_path === "string") {
    const body = typeof input.content === "string" ? input.content : typeof input.new_string === "string" ? input.new_string : "";
    return [input.file_path, body].filter(Boolean);
  }
  const detail = agentToolDetail(name, input);
  if (detail) return [detail];
  const json = JSON.stringify(input, null, 2);
  return json && json !== "{}" ? [json] : [];
}
