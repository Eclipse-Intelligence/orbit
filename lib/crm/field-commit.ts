export type FieldEdit = {
  draft: string;
  shownAtFocus: string;
  base: string;
  required?: boolean;
  failed?: boolean;
};

export function fieldCommitValue({ draft, shownAtFocus, base, required = false, failed = false }: FieldEdit): string | null {
  if (draft === shownAtFocus && !failed) return null;
  const cleaned = draft.trim();
  if (required && !cleaned) return null;
  if (cleaned === base.trim() && !failed) return null;
  return cleaned;
}
