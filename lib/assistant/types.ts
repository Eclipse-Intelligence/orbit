export class AssistantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssistantError";
  }
}

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type Source = { url: string; title: string | null };
