"use client";

import { useState } from "react";
import Markdown from "@/components/assistant/markdown";
import Button from "@/components/_ui/button";
import CopyButton from "@/components/_ui/copy-button";
import { noteParts } from "@/lib/campaigns/format";
import { formatDayShort } from "@/lib/companies";

export type CampaignNoteView = { id: string; title: string; body: string; workflowName: string; createdAt: string };

function Note({ note }: { note: CampaignNoteView }) {
  return (
    <article className="flex min-w-0 flex-col gap-2.5">
      <div className="flex flex-col gap-0.5">
        {note.title && <h3 className="wrap-anywhere">{note.title}</h3>}
        <p className="caption-style text-subtle">
          {note.workflowName ? `${note.workflowName} · ` : ""}
          <time dateTime={note.createdAt}>{formatDayShort(note.createdAt)}</time>
        </p>
      </div>
      {noteParts(note.body).map((part, index) =>
        part.wording ? (
          <div key={index} className="bg-surface-field flex max-w-[47.5em] flex-col items-start gap-3 rounded-lg p-3">
            <p className="ui-style wrap-anywhere whitespace-pre-wrap">{part.text}</p>
            <CopyButton text={part.text} ariaLabel="Copy wording" className="hit" />
          </div>
        ) : (
          <div key={index} className="max-w-[47.5em]">
            <Markdown text={part.text} />
          </div>
        ),
      )}
    </article>
  );
}

export default function CampaignNotes({ notes }: { notes: CampaignNoteView[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? notes : notes.slice(0, 1);
  return (
    <div className="flex flex-col gap-5">
      {shown.map((note) => (
        <Note key={note.id} note={note} />
      ))}
      {notes.length > 1 && (
        <Button variant="ghost" size="sm" aria-expanded={all} onClick={() => setAll((value) => !value)} className="hit self-start">
          {all ? "Show latest only" : `Show ${notes.length - 1} earlier`}
        </Button>
      )}
    </div>
  );
}
