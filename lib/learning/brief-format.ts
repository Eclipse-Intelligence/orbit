export const DUE_HEADING = "Due today";
export const LOOKS_DONE_HEADING = "Looks done";
export const QUIET_HEADING = "Opportunities gone quiet";
export const WORTH_SENDING_HEADING = "Worth sending";
export const SUGGESTED_TASK = "Suggested task:";
export const CREATE_THOSE = "Create those";
export const CLOSE_THOSE = "Close those";
export const DRAFT_THOSE = "Draft those";

export function suggestsTasks(body: string) {
  const lines = body.split("\n");
  const start = lines.findIndex((line) => line.trim() === `### ${QUIET_HEADING}`);
  if (start < 0) return false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("### ")) return false;
    if (line.startsWith("- ") && line.includes(SUGGESTED_TASK)) return true;
  }
  return false;
}

export function suggestsClosing(body: string) {
  const lines = body.split("\n");
  const start = lines.findIndex((line) => line.trim() === `### ${LOOKS_DONE_HEADING}`);
  if (start < 0) return false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("### ")) return false;
    if (line.startsWith("- [") && line.includes("](/tasks?task=")) return true;
  }
  return false;
}

export function suggestsDrafts(body: string) {
  return body.split("\n").some((line) => line.trim() === `### ${WORTH_SENDING_HEADING}`);
}

export function markdownText(value: string) {
  return value.replace(/\s+/g, " ").replace(/\[/g, "(").replace(/\]/g, ")").replace(/[*`]/g, "").trim();
}
