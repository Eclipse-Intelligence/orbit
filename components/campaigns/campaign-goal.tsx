"use client";

import { useState, type FormEvent } from "react";
import { setCampaignGoalAction } from "@/app/(crm)/campaigns/actions";
import Button from "@/components/_ui/button";
import { Textarea } from "@/components/_ui/textarea";
import { GOAL_MAX } from "@/lib/campaigns/types";
import { cn } from "@/lib/utils";

export default function CampaignGoal({ campaignId, goal, canEdit }: { campaignId: string; goal: string; canEdit: boolean }) {
  const [draft, setDraft] = useState(goal);
  const [saved, setSaved] = useState(goal);
  const [seen, setSeen] = useState(goal);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);

  if (goal !== seen) {
    setSeen(goal);
    setSaved(goal);
    if (draft === saved) setDraft(goal);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const sent = draft;
    setPending(true);
    setStatus(null);
    const outcome = await setCampaignGoalAction(campaignId, sent).catch(() => ({ error: "Couldn't save. Try again.", goal: undefined }));
    setPending(false);
    if (outcome.error || outcome.goal === undefined) {
      setStatus({ text: outcome.error ?? "Couldn't save. Try again.", error: true });
      return;
    }
    const next = outcome.goal;
    setSaved(next);
    setDraft((current) => (current === sent ? next : current));
    setStatus({ text: "Saved", error: false });
  }

  if (!canEdit) return <p className="max-w-[47.5em] wrap-anywhere whitespace-pre-line">{goal}</p>;

  return (
    <form onSubmit={(event) => void save(event)} className="flex flex-col gap-3">
      <Textarea
        aria-label="Goal"
        rows={2}
        maxLength={GOAL_MAX}
        value={draft}
        placeholder="What this campaign should achieve"
        onChange={(event) => {
          setDraft(event.target.value);
          setStatus(null);
        }}
        className="min-h-16"
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="secondary" size="sm" disabled={pending || draft.trim() === saved} className="hit">
          {pending ? "Saving…" : "Save"}
        </Button>
        {status && (
          <span role={status.error ? "alert" : "status"} className={cn("caption-style", status.error ? "text-danger" : "text-subtle")}>
            {status.text}
          </span>
        )}
      </div>
    </form>
  );
}
