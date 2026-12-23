"use client";

import Button from "@/components/_ui/button";

export default function UndoToast({ text, onUndo }: { text: string; onUndo: () => void }) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+4.5rem)] z-50 flex justify-center px-4">
      <div
        role="status"
        className="bg-surface-active shadow-overlay caption-style animate-in fade-in-0 slide-in-from-bottom-1 ease-power3-out pointer-events-auto flex max-w-full items-center gap-2.5 rounded-full py-1.5 pr-1.5 pl-3.5 backdrop-blur duration-200"
      >
        <span className="text-foreground truncate">{text}</span>
        <Button variant="secondary" size="sm" className="hit h-6 rounded-full py-0" onClick={onUndo}>
          Undo
        </Button>
      </div>
    </div>
  );
}
