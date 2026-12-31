"use client";

import { useState } from "react";
import Link from "next/link";
import Button from "@/components/_ui/button";
import Tag from "@/components/_ui/tag";
import { statusTag } from "@/components/proposals/status";
import { relativeWhen } from "@/lib/companies";
import type { DocumentSummary } from "@/lib/proposals/documents";

const FILTERS = [
  { id: "all", label: "All" },
  { id: "draft", label: "Drafts" },
  { id: "open", label: "Waiting" },
  { id: "completed", label: "Signed" },
  { id: "closed", label: "Declined or expired" },
  { id: "withdrawn", label: "Withdrawn" },
] as const;

function matches(filter: string, item: DocumentSummary) {
  if (filter === "draft") return item.status === "draft";
  if (filter === "open") return item.status === "sent" || item.status === "viewed" || item.status === "client_signed";
  if (filter === "completed") return item.status === "completed";
  if (filter === "closed") return item.status === "declined" || item.status === "expired";
  if (filter === "withdrawn") return item.status === "withdrawn";
  return true;
}

function activity(item: DocumentSummary) {
  if (item.status === "completed" && item.completedAt) return `Signed ${relativeWhen(item.completedAt).toLowerCase()}`;
  if (item.lastViewedAt) return `Opened ${relativeWhen(item.lastViewedAt).toLowerCase()}${item.viewCount > 1 ? `, ${item.viewCount} times` : ""}`;
  if (item.sentAt) return `Sent ${relativeWhen(item.sentAt).toLowerCase()}`;
  return `Edited ${relativeWhen(item.updatedAt).toLowerCase()}`;
}

export default function DocumentList({ documents, empty }: { documents: DocumentSummary[]; empty: string }) {
  const [filter, setFilter] = useState<string>("all");
  const shown = documents.filter((item) => matches(filter, item));

  return (
    <>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter">
        {FILTERS.map((item) => (
          <Button key={item.id} variant={filter === item.id ? "secondary" : "ghost"} size="sm" aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>
            {item.label}
          </Button>
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="caption-style text-subtle">
          {documents.length === 0 ? empty : "No matches"}
        </p>
      ) : (
        <ul className="border-border flex flex-col rounded-xl border">
          {shown.map((item) => {
            const tag = statusTag(item.status);
            return (
              <li key={item.id} className="border-border border-b last:border-b-0">
                <Link href={item.href} className="flex items-center gap-3 px-4 py-3 hover:bg-white/3">
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="truncate text-[14px] leading-5">{item.title}</span>
                    <span className="caption-style text-subtle truncate">
                      {[item.companyName, item.contactName, activity(item)].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  {item.totalLabel && <span className="text-soft hidden shrink-0 text-[13px] tabular-nums sm:inline">{item.totalLabel}</span>}
                  {item.kind === "nda" && <Tag tone="blue">NDA</Tag>}
                  <Tag tone={tag.tone}>{tag.label}</Tag>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
