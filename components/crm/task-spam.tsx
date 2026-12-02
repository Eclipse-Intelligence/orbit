"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import HoldButton from "@/components/_ui/hold-button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/_ui/popover";
import { useComposer } from "@/components/mail/compose-dock";
import { handTaskToAgentAction } from "@/app/(crm)/tasks/agent";
import { seesTaskRun, taskRunActive } from "@/lib/assistant/task-run-labels";
import { canMarkSpam } from "@/lib/crm/suggested-task";
import type { Task } from "@/lib/crm/types";
import MoreIcon from "@/public/assets/images/_common/more.svg";
import OrbitAgentIcon from "@/public/assets/images/assistant/orbit-agent.svg";

export const HAND_FAILED = "Couldn't hand it to Orbit Agent. Try again.";

export function rowHandable(task: Task, viewerId: string, completed: boolean) {
  return !completed && !task.completedAt && !task.archivedAt && seesTaskRun(task, viewerId) && !(task.withAgent && taskRunActive(task.withAgent.state));
}

export default function TaskSpamMenu({ task, onSpam, handFor }: { task: Task; onSpam?: (task: Task) => void; handFor?: string | null }) {
  const [open, setOpen] = useState(false);
  const [handing, setHanding] = useState(false);
  const router = useRouter();
  const composer = useComposer();
  const spam = Boolean(onSpam && canMarkSpam(task));
  const hand = Boolean(handFor) && rowHandable(task, handFor!, false);
  if (!spam && !hand) return null;

  async function handOver() {
    if (handing) return;
    setOpen(false);
    setHanding(true);
    const result = await handTaskToAgentAction(task.id).catch(() => ({ error: HAND_FAILED }));
    setHanding(false);
    if (result.error) {
      composer.showToast({ message: result.error, tone: "alert" });
      return;
    }
    router.refresh();
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Task actions" title="Task actions" disabled={handing} className="hit size-[34px]">
          <MoreIcon aria-hidden className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="flex w-56 flex-col gap-1 p-1 [@media(pointer:coarse)]:gap-3">
        {hand && (
          <Button variant="item" size="md" onClick={() => void handOver()} className="hit ui-style items-center gap-2">
            <OrbitAgentIcon aria-hidden className="text-subtle size-3.5 shrink-0" />
            Hand to Orbit Agent
          </Button>
        )}
        {spam && (
          <HoldButton
            size="sm"
            className="w-full"
            holding="Keep holding to mark as spam"
            onConfirm={() => {
              setOpen(false);
              onSpam!(task);
            }}
          >
            Hold to mark as spam
          </HoldButton>
        )}
      </PopoverContent>
    </Popover>
  );
}
