"use client";

import { useState } from "react";
import Button from "@/components/_ui/button";
import SectionHeader from "@/components/crm/section-header";
import type { Viewer } from "@/components/crm/viewer";
import CreateAgreementDialog from "@/components/proposals/create-agreement-dialog";
import DocumentList from "@/components/proposals/document-list";
import type { DocumentSummary } from "@/lib/proposals/documents";

export default function AgreementsScreen({ viewer, documents }: { viewer: Viewer; documents: DocumentSummary[] }) {
  const [creating, setCreating] = useState(false);

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SectionHeader
        title="Agreements"
        viewer={viewer}
        action={
          <Button variant="primary" size="sm" data-shortcut="add-record" onClick={() => setCreating(true)}>
            New agreement
          </Button>
        }
      />
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto flex w-full max-w-[60em] flex-col gap-6 px-4 py-6 pb-24">
          <DocumentList documents={documents} empty="No agreements" />
        </div>
      </div>
      <CreateAgreementDialog open={creating} onOpenChange={setCreating} />
    </section>
  );
}
