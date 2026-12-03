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
  exec_command: "Running a command",
  apply_patch: "Editing files",
  web_search: "Searching the web",
  view_image: "Viewing an image",
  image_generation: "Making an image",
  request_user_input: "Asking you",
  request_permissions: "Asking for more access",
  open_url: "Opening a link",
  compact: "Compacting the chat",
};

const DETAIL_KEYS: Record<string, string> = {
  Bash: "description",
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
  exec_command: "command",
  web_search: "query",
  view_image: "path",
  open_url: "url",
};

function oneLine(text: string, max = 120) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function firstPath(input: Record<string, unknown>) {
  const first = Array.isArray(input.changes) ? input.changes[0] : undefined;
  return first && typeof first === "object" ? (first as Record<string, unknown>).path : undefined;
}

export function agentToolDetail(name: string, input: Record<string, unknown>) {
  const network = networkOnly(name, input);
  if (network) return network;
  if (name === "apply_patch") {
    const path = firstPath(input);
    return typeof path === "string" && path.trim() ? oneLine(path) : null;
  }
  const key = DETAIL_KEYS[name];
  const value = key ? input[key] : undefined;
  return typeof value === "string" && value.trim() ? oneLine(value) : null;
}

function networkOnly(name: string, input: Record<string, unknown>) {
  return name === "exec_command" && !(typeof input.command === "string" && input.command.trim()) && typeof input.network === "string" && input.network.trim() ? oneLine(input.network.trim().split(/\s+/).at(-1)!) : null;
}

export function agentToolLabel(name: string, input: Record<string, unknown> = {}) {
  const network = networkOnly(name, input);
  if (network) return `Using the network: ${network}`;
  const server = /^mcp__(.+?)__(.+)$/.exec(name);
  const base = LABELS[name] ?? (server ? `${server[1]}: ${server[2]}` : name.startsWith("agent_") ? "Working with a subagent" : name);
  const detail = agentToolDetail(name, input);
  return detail ? `${base}: ${detail}` : base;
}

function shown(value: unknown) {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2) ?? String(value);
}

function fields(input: Record<string, unknown>, keys: [string, string][]) {
  return keys.flatMap(([key, label]) => (input[key] === undefined ? [] : [`${label}: ${shown(input[key])}`]));
}

export function agentToolLines(name: string, input: Record<string, unknown>) {
  const rest = (known: string[]) => {
    const others = Object.fromEntries(Object.entries(input).filter(([key]) => !known.includes(key)));
    return Object.keys(others).length > 0 ? [JSON.stringify(others, null, 2)] : [];
  };
  if (name === "Bash") return [...fields(input, [["command", "Command"], ["description", "Why"]]), ...rest(["command", "description"])];
  if (name === "exec_command") return [...fields(input, [["command", "Command"], ["cwd", "Folder"], ["network", "Network"]]), ...rest(["command", "cwd", "network"])];
  if (name === "apply_patch") {
    const changes = Array.isArray(input.changes) ? input.changes : [];
    return [
      ...changes.flatMap((change) => {
        const entry = change && typeof change === "object" ? (change as Record<string, unknown>) : {};
        return [...fields(entry, [["path", "File"], ["kind", "Change"], ["diff", "Diff"]])];
      }),
      ...rest(["changes"]),
    ];
  }
  if (name === "Write") return [...fields(input, [["file_path", "File"], ["content", "Content"]]), ...rest(["file_path", "content"])];
  if (name === "Edit") {
    return [...fields(input, [["file_path", "File"], ["old_string", "Replace"], ["new_string", "With"], ["replace_all", "Every match"]]), ...rest(["file_path", "old_string", "new_string", "replace_all"])];
  }
  if (name === "MultiEdit") {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    return [
      ...fields(input, [["file_path", "File"]]),
      ...edits.flatMap((edit, index) => {
        const entry = edit && typeof edit === "object" ? (edit as Record<string, unknown>) : {};
        return [`Edit ${index + 1}`, ...fields(entry, [["old_string", "Replace"], ["new_string", "With"], ["replace_all", "Every match"]])];
      }),
      ...rest(["file_path", "edits"]),
    ];
  }
  if (name === "NotebookEdit") {
    return [
      ...fields(input, [["notebook_path", "Notebook"], ["cell_id", "Cell"], ["cell_type", "Cell type"], ["edit_mode", "Change"], ["new_source", "Source"]]),
      ...rest(["notebook_path", "cell_id", "cell_type", "edit_mode", "new_source"]),
    ];
  }
  return Object.keys(input).length > 0 ? [JSON.stringify(input, null, 2)] : [];
}
