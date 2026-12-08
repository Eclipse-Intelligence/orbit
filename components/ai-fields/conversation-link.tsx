"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { shortDate } from "@/components/ai-fields/ai-cells";
import { SourceFocusProvider, useSourceFocus, type SourceFocus } from "@/components/crm/source-focus";
import type { AiAnswer, AiConversation, AiField } from "@/lib/ai-fields/types";
import { campaignThreadPath } from "@/lib/campaigns/format";

const linkClass =
  "caption-style text-subtle hover:text-foreground focus-visible:ring-ring/60 w-fit pointer-coarse:py-2 cursor-pointer rounded-sm text-left underline decoration-white/30 underline-offset-2 outline-none focus-visible:ring-2 aria-pressed:text-foreground";

export function conversationText(conversation: AiConversation) {
  return [conversation.label, shortDate(conversation.at)].filter(Boolean).join(" · ");
}

function focusOf(answer: AiAnswer | undefined): SourceFocus | null {
  const activityId = answer?.conversation?.activityId;
  return answer && activityId && answer.reason ? { activityId, quote: answer.reason, fieldId: answer.fieldId } : null;
}

export function AnswerFocusProvider({ answers, said = null, timeline, children }: { answers: AiAnswer[]; said?: SourceFocus | null; timeline: { id: string }[]; children: ReactNode }) {
  const asked = useSearchParams().get("answer");
  const [initial] = useState(() => {
    const focus = said ?? focusOf(answers.find((answer) => answer.fieldId === asked));
    return focus && timeline.some((activity) => activity.id === focus.activityId) ? focus : null;
  });
  return (
    <SourceFocusProvider initial={initial} listed={timeline}>
      {children}
    </SourceFocusProvider>
  );
}

export function useQuoteShown(answer: AiAnswer) {
  const { focus, has } = useSourceFocus();
  const activityId = answer.conversation?.activityId;
  return !activityId || !has(activityId) || focus?.fieldId === answer.fieldId;
}

export default function ConversationLink({ field, answer }: { field: AiField; answer: AiAnswer }) {
  const { open, focus, has } = useSourceFocus();
  if (!answer.conversation) return null;
  const text = conversationText(answer.conversation);
  if (answer.conversation.prospectId) {
    return (
      <Link href={campaignThreadPath(answer.conversation.prospectId)} className={linkClass}>
        {text}
      </Link>
    );
  }
  const target = focusOf(answer);
  if (!target || !has(target.activityId)) return <span className="caption-style text-subtle">{text}</span>;
  return (
    <button type="button" aria-pressed={focus?.fieldId === field.id} aria-label={`${text}. Show where ${field.label} was said`} onClick={() => open(target)} className={linkClass}>
      {text}
    </button>
  );
}
