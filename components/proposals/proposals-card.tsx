"use client";

import { useState } from "react";
import Link from "next/link";
import Button from "@/components/_ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/_ui/dropdown-menu";
import Tag from "@/components/_ui/tag";
import DetailSection from "@/components/companies/detail/detail-section";
import CreateAgreementDialog from "@/components/proposals/create-agreement-dialog";
import CreateProposalDialog from "@/components/proposals/create-proposal-dialog";
import { statusTag } from "@/components/proposals/status";
import type { DocumentSummary } from "@/lib/proposals/documents";
import { KIND_LABELS } from "@/lib/proposals/model";

export default function ProposalsCard({
  documents,
  company,
  contactId,
  className,
}: {
  documents: DocumentSummary[];
  company: { id: string; name: string } | null;
  contactId?: string | null;
  className?: string;
}) {
  const [creating, setCreating] = useState<"proposal" | "agreement" | null>(null);
  return (
    <DetailSection
      title="Proposals and agreements"
      className={className}
      action={
        company ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="secondary" size="sm">
                New
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuItem onSelect={() => setCreating("proposal")}>Proposal</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setCreating("agreement")}>Agreement</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null
      }
    >
      {documents.length === 0 ? (
        <p className="caption-style text-subtle">{company ? "No proposals or agreements" : "Link this contact to a company first."}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {documents.slice(0, 6).map((item) => {
            const tag = statusTag(item.status);
            return (
              <li key={item.id} className="flex items-start gap-2">
                <Link href={item.href} className="flex min-w-0 flex-1 flex-col gap-0.5 hover:underline">
                  <span className="truncate text-[14px] leading-5">{item.title}</span>
                  <span className="caption-style text-subtle truncate">{[item.totalLabel, item.contactName].filter(Boolean).join(" · ")}</span>
                </Link>
                {item.kind !== "proposal" && <Tag tone="blue">{KIND_LABELS[item.kind]}</Tag>}
                <Tag tone={tag.tone}>{tag.label}</Tag>
              </li>
            );
          })}
        </ul>
      )}
      {company && (
        <>
          <CreateProposalDialog open={creating === "proposal"} onOpenChange={(open) => setCreating(open ? "proposal" : null)} company={company} contactId={contactId ?? null} />
          <CreateAgreementDialog open={creating === "agreement"} onOpenChange={(open) => setCreating(open ? "agreement" : null)} company={company} contactId={contactId ?? null} />
        </>
      )}
    </DetailSection>
  );
}
