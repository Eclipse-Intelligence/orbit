import type { ToolCall } from "@/lib/assistant/types";

function escape(text: string) {
  return text.replace(/<\s*\/\s*(conversation|user|assistant|tool_call|tool_result|learned_notes)\s*>/gi, "<\\/$1>");
}

function attribute(text: string) {
  return text.replace(/[^\w-]/g, "").slice(0, 120);
}

export type TranscriptMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string; name?: string };

export function buildPrompt(messages: TranscriptMessage[], options: { contextOnly?: boolean } = {}) {
  const lastUser = messages.map((message) => message.role).lastIndexOf("user");
  const endsWithUser = lastUser === messages.length - 1 && lastUser >= 0;
  const earlier = endsWithUser ? messages.slice(0, lastUser) : messages;
  const names = new Map<string, string>();
  const blocks: string[] = [];

  for (const message of earlier) {
    if (message.role === "user") {
      blocks.push(`<user>\n${escape(String(message.content ?? ""))}\n</user>`);
    } else if (message.role === "assistant") {
      if (message.content) blocks.push(`<assistant>\n${escape(message.content)}\n</assistant>`);
      for (const call of message.tool_calls ?? []) {
        names.set(call.id, call.function.name);
        blocks.push(`<tool_call id="${attribute(call.id)}" name="${attribute(call.function.name)}">\n${escape(call.function.arguments || "{}")}\n</tool_call>`);
      }
    } else if (message.role === "tool") {
      const name = names.get(message.tool_call_id) ?? message.name ?? "tool";
      blocks.push(`<tool_result id="${attribute(message.tool_call_id)}" name="${attribute(name)}">\n${escape(message.content)}\n</tool_result>`);
    }
  }

  const history = blocks.length > 0 ? `Earlier in this conversation:\n<conversation>\n${blocks.join("\n")}\n</conversation>` : "";

  if (endsWithUser) {
    const latest = String(messages[lastUser].content ?? "");
    return history ? `${history}\n\nThe user's latest message:\n${latest}` : latest;
  }
  if (options.contextOnly) return history;
  return `${history}\n\nThe user has just approved or cancelled the actions you proposed. Their results are the last tool results above. Tell the user briefly what happened, then carry on with anything left to do.`;
}
