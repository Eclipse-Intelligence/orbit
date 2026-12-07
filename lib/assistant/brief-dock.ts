export type DockBrief = { id: string; createdAt: string };

export function briefKey(brief: DockBrief) {
  return `${brief.id}:${brief.createdAt}`;
}

export function pendingBrief<T extends DockBrief>(brief: T | null, handled: string | null) {
  return brief && briefKey(brief) !== handled ? brief : null;
}

export function opensBriefOnExpand(state: { pending: boolean; busy: boolean; working: boolean; messages: number }) {
  return state.pending && !state.busy && !state.working && state.messages === 0;
}

export function offersCreateThose(state: { messages: { role: string; suggestsTasks?: boolean; suggestsClosing?: boolean; waiting?: boolean }[]; busy: boolean; working: boolean }) {
  if (state.busy || state.working) return false;
  const shown = state.messages.filter((message) => !message.waiting);
  return shown.length > 0 && shown.every((message) => message.role !== "user") && shown.some((message) => message.suggestsTasks === true);
}

export function offersCloseThose(state: { messages: { role: string; suggestsTasks?: boolean; suggestsClosing?: boolean; waiting?: boolean }[]; busy: boolean; working: boolean }) {
  if (state.busy || state.working) return false;
  const shown = state.messages.filter((message) => !message.waiting);
  return shown.length > 0 && shown.every((message) => message.role !== "user") && shown.some((message) => message.suggestsClosing === true);
}

export function offersDraftThose(state: { messages: { role: string; suggestsDrafts?: boolean; waiting?: boolean }[]; busy: boolean; working: boolean }) {
  if (state.busy || state.working) return false;
  const shown = state.messages.filter((message) => !message.waiting);
  return shown.length > 0 && shown.every((message) => message.role !== "user") && shown.some((message) => message.suggestsDrafts === true);
}
