const READING_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "jq",
  "ls",
  "wc",
  "stat",
  "pwd",
  "cut",
  "tr",
  "echo",
]);

const CURL_SWITCHES = new Set([
  "--silent",
  "--show-error",
  "--location",
  "--head",
  "--include",
  "--fail",
  "--compressed",
  "--insecure",
  "--http1.1",
  "--http2",
]);
const CURL_WITH_VALUE = new Set([
  "-A",
  "--user-agent",
  "-H",
  "--header",
  "-e",
  "--referer",
  "-m",
  "--max-time",
  "--connect-timeout",
  "--max-redirs",
  "-r",
  "--range",
]);
const CURL_SHORT = /^-[sSLIifk]+$/;
const WEB_ADDRESS = /^https?:\/\/[^\s]+$/i;

const UNSAFE_OUTSIDE_QUOTES = new Set([
  ";",
  "&",
  ">",
  "<",
  "`",
  "(",
  ")",
  "$",
  "\\",
  "\n",
  "\r",
  "#",
  "{",
  "}",
]);
const WILDCARDS = new Set(["*", "?", "[", "]"]);

type Segment = { words: string[]; wildcards: boolean };
const UNSAFE_IN_DOUBLE_QUOTES = new Set(["$", "`", "\\"]);

function pipeline(command: string): Segment[] | null {
  const segments: Segment[] = [{ words: [], wildcards: false }];
  let word: string | null = null;
  let quote: "'" | '"' | null = null;
  const finishWord = () => {
    if (word !== null) segments[segments.length - 1].words.push(word);
    word = null;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (UNSAFE_IN_DOUBLE_QUOTES.has(char)) return null;
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
      continue;
    }
    if (char === " " || char === "\t") {
      finishWord();
      continue;
    }
    if (char === "|") {
      if (command[index + 1] === "|") return null;
      finishWord();
      segments.push({ words: [], wildcards: false });
      continue;
    }
    if (UNSAFE_OUTSIDE_QUOTES.has(char)) return null;
    if (WILDCARDS.has(char)) segments[segments.length - 1].wildcards = true;
    word = (word ?? "") + char;
  }
  if (quote) return null;
  finishWord();
  return segments.every((segment) => segment.words.length > 0) ? segments : null;
}

const SORT_SHORT = /^-[nrufhVbMgs]+$/;
const SORT_WITH_VALUE = /^-[kt]/;
const UNIQ_SHORT = /^-[cdui]+$/;
const UNIQ_WITH_VALUE = new Set(["-f", "-s", "-w"]);

function onlyAllowedOptions(args: string[], short: RegExp, withValue: (arg: string) => "glued" | "next" | null, files: number) {
  let named = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("-") || arg === "-") {
      named += 1;
      continue;
    }
    if (short.test(arg)) continue;
    const value = withValue(arg);
    if (value === "glued") continue;
    if (value === "next" && index + 1 < args.length) {
      index += 1;
      continue;
    }
    return false;
  }
  return named <= files;
}

function sortsWithoutWriting(args: string[]) {
  return onlyAllowedOptions(args, SORT_SHORT, (arg) => (SORT_WITH_VALUE.test(arg) ? (arg.length > 2 ? "glued" : "next") : null), Number.POSITIVE_INFINITY);
}

function countsWithoutWriting(args: string[]) {
  return onlyAllowedOptions(args, UNIQ_SHORT, (arg) => (UNIQ_WITH_VALUE.has(arg) ? "next" : /^-[fsw]\d+$/.test(arg) ? "glued" : null), 1);
}

function readsTheWeb(args: string[]) {
  let addresses = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (CURL_WITH_VALUE.has(arg)) {
      if (index + 1 >= args.length || args[index + 1].startsWith("@")) return false;
      index += 1;
    } else if (CURL_SWITCHES.has(arg) || CURL_SHORT.test(arg)) {
      continue;
    } else if (WEB_ADDRESS.test(arg)) {
      addresses += 1;
    } else {
      return false;
    }
  }
  return addresses > 0;
}

export function readOnlyCommand(command: unknown) {
  if (typeof command !== "string" || command.trim() === "") return false;
  const segments = pipeline(command.trim());
  if (!segments) return false;
  return segments.every(({ words: [name, ...args], wildcards }) => {
    if (READING_COMMANDS.has(name)) return true;
    if (wildcards) return false;
    return (name === "curl" && readsTheWeb(args)) || (name === "sort" && sortsWithoutWriting(args)) || (name === "uniq" && countsWithoutWriting(args));
  });
}
