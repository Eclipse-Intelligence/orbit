"use client";

import { ActorMark } from "@/components/assistant/agent-mark";
import { ChatAvatar } from "@/components/chat/chat-context";
import { HookAvatar } from "@/components/chat/hook-message";
import { askedByLine, type Writer } from "@/lib/authorship";
import type { ChatHookCard, ChatVia } from "@/lib/chat/types";
import { cn } from "@/lib/utils";

type Authored = { id: string; author: { id: string | null; name: string }; agent?: Writer | null; via?: ChatVia | null; hook?: ChatHookCard | null };

export function MessageAvatar({ message, size = "lg", className }: { message: Authored; size?: "md" | "lg"; className?: string }) {
  if (message.hook) return <HookAvatar size={size} className={className} />;
  if (message.agent) return <ActorMark kind={message.agent.kind} name={message.agent.name} size={size} className={className} decorative />;
  return <ChatAvatar person={{ id: message.author.id ?? `former:${message.author.name}`, name: message.author.name }} size={size} className={className} />;
}

export function MessageAuthor({ message, className }: { message: Authored; className?: string }) {
  if (message.agent) {
    return (
      <>
        <span title={message.agent.name} className={cn("min-w-0 truncate font-medium", className)}>
          {message.agent.name}
        </span>
        <span className="caption-style text-subtle max-w-[50%] min-w-0 shrink-0 truncate">{askedByLine(message.author.name)}</span>
      </>
    );
  }
  return (
    <span className={cn("min-w-0 truncate font-medium", className)}>
      {message.author.name}
      {message.via && <span className="text-subtle font-normal"> via {message.via.name}</span>}
    </span>
  );
}
