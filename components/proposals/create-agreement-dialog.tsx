"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/_ui/dialog";
import { Input } from "@/components/_ui/input";
import RecordPicker, { type PickedRecord } from "@/components/crm/record-picker";
import { useDocPicks } from "@/components/crm/task-doc-picker";
import { createAgreementAction, createProposalAction, proposalOptionsAction } from "@/app/(crm)/proposals/actions";
import type { DocPick } from "@/lib/docs/client-types";
import type { Template } from "@/lib/proposals/catalogue";
import { documentHref } from "@/lib/proposals/model";
import { reloadIfStaleDeploy } from "@/lib/stale-deploy";
import { docPickNotice } from "@/lib/task-doc-picks";
import FileSignatureIcon from "@/public/assets/images/companies/sidebar/file-signature.svg";
import DocIcon from "@/public/assets/images/docs/doc.svg";
import LockIcon from "@/public/assets/images/docs/lock.svg";

const DOCS_SHOWN = 5;

type Source = { kind: "doc"; doc: DocPick } | { kind: "template"; template: Template };

export default function CreateAgreementDialog({
  open,
  onOpenChange,
  companyId,
  contact,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId?: string;
  contact?: PickedRecord | null;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[600px]" aria-describedby={undefined}>{open && <CreateForm companyId={companyId} contact={contact ?? null} onClose={() => onOpenChange(false)} />}</DialogContent>
    </Dialog>
  );
}

function SourceOption({ checked, onChoose, icon, name, children }: { checked: boolean; onChoose: () => void; icon: ReactNode; name: string; children?: ReactNode }) {
  return (
    <label className="border-border text-soft has-checked:text-foreground has-[:focus-visible]:ring-ring/60 flex min-h-[42px] cursor-pointer items-center gap-2.5 border-b px-3 text-[14px] last:border-b-0 hover:bg-white/3 has-checked:bg-[var(--tag-purple-bg)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset [@media(pointer:coarse)]:min-h-11">
      <input type="radio" name="agreement-source" className="sr-only" checked={checked} onChange={onChoose} />
      {icon}
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {children}
    </label>
  );
}

function CreateForm({ companyId, contact: preset, onClose }: { companyId?: string; contact: PickedRecord | null; onClose: () => void }) {
  const router = useRouter();
  const [contact, setContact] = useState(preset);
  const [ndas, setNdas] = useState<Template[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [docQuery, setDocQuery] = useState("");
  const [source, setSource] = useState<Source | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const found = useDocPicks(docQuery, null);
  const picked = source?.kind === "doc" ? source.doc : null;
  const listed = (found.docs ?? []).slice(0, DOCS_SHOWN);
  const docs = picked && !listed.some((doc) => doc.id === picked.id) ? [picked, ...listed] : listed;
  const notice = found.docs || found.failed ? (docPickNotice(docQuery, found.docs, found.failed) ?? (docs.length === 0 ? "No docs" : null)) : "Loading…";
  const suggested = [source?.kind === "template" ? "NDA" : "Agreement", contact?.company?.name ?? contact?.name].filter(Boolean).join(" with ");
  const reason = !contact ? "Choose a contact." : !source ? "Choose a doc or an NDA template." : null;

  useEffect(() => {
    let live = true;
    void proposalOptionsAction(null).then(
      (result) => {
        if (!live) return;
        if (result.data) setNdas(result.data.templates.filter((item) => item.kind === "nda"));
        else setError(result.error ?? "Couldn't load templates.");
      },
      (problem: unknown) => {
        if (live && !reloadIfStaleDeploy(problem)) setError("Couldn't load templates. Try again.");
      },
    );
    return () => {
      live = false;
    };
  }, []);

  async function create() {
    if (!contact || !source) return;
    setBusy(true);
    setError(null);
    const who = { contactId: contact.id, title: title.trim() || undefined };
    let result: Awaited<ReturnType<typeof createAgreementAction>>;
    try {
      result = await (source.kind === "doc"
        ? createAgreementAction({ ...who, docId: source.doc.id })
        : createProposalAction({ ...who, templateId: source.template.id, currency: "GBP", items: [] }));
    } catch (problem) {
      setBusy(false);
      if (!reloadIfStaleDeploy(problem)) setError("Couldn't create it. Try again.");
      return;
    }
    if (!result.data) {
      setBusy(false);
      setError(result.error ?? "Couldn't create it.");
      return;
    }
    onClose();
    router.push(documentHref(result.data, source.kind === "doc" ? "agreement" : "nda"));
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>New agreement</DialogTitle>
      </DialogHeader>
      <div className="flex max-h-[65dvh] flex-col gap-5 overflow-y-auto px-6 py-5">
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor="agreement-contact" className="caption-style text-subtle">
            Contact
          </label>
          <RecordPicker id="agreement-contact" kind="contact" value={contact} onChange={setContact} placeholder="Choose a contact" companyId={companyId} />
          {contact?.company && <p className="caption-style text-subtle">At {contact.company.name}</p>}
        </div>

        <fieldset className="flex min-w-0 flex-col gap-1.5">
          <legend className="caption-style text-subtle pb-1.5">Doc</legend>
          <Input type="search" aria-label="Search docs" placeholder="Search docs" autoComplete="off" value={docQuery} onChange={(event) => setDocQuery(event.target.value)} />
          {notice && (
            <p role={found.failed ? "alert" : "status"} className={found.failed ? "caption-style text-danger py-1" : "caption-style text-subtle py-1"}>
              {notice}
            </p>
          )}
          {docs.length > 0 && (
            <div className="border-line-strong overflow-hidden rounded-xl border">
              {docs.map((doc) => (
                <SourceOption
                  key={doc.id}
                  name={doc.title || "Untitled"}
                  icon={<DocIcon aria-hidden className="text-subtle size-3.5 shrink-0" />}
                  checked={picked?.id === doc.id}
                  onChoose={() => setSource({ kind: "doc", doc })}
                >
                  <span className="caption-style text-subtle flex shrink-0 items-center gap-1.5">
                    {!doc.shared && <LockIcon aria-hidden className="size-3" />}
                    {doc.shared ? "Shared" : "Private"}
                  </span>
                </SourceOption>
              ))}
            </div>
          )}
        </fieldset>

        {ndas.length > 0 && (
          <fieldset className="flex min-w-0 flex-col">
            <legend className="caption-style text-subtle pb-1.5">Or an NDA template</legend>
            <div className="border-line-strong overflow-hidden rounded-xl border">
              {ndas.map((template) => (
                <SourceOption
                  key={template.id}
                  name={template.name}
                  icon={<FileSignatureIcon aria-hidden className="text-subtle size-3.5 shrink-0" />}
                  checked={source?.kind === "template" && source.template.id === template.id}
                  onChoose={() => setSource({ kind: "template", template })}
                />
              ))}
            </div>
          </fieldset>
        )}

        <div className="flex flex-col gap-1.5">
          <label htmlFor="agreement-title" className="caption-style text-subtle">
            Title (optional)
          </label>
          <Input id="agreement-title" value={title} maxLength={200} placeholder={picked?.title || suggested} onChange={(event) => setTitle(event.target.value)} />
        </div>
      </div>
      <DialogFooter>
        {error ? (
          <p role="alert" className="caption-style text-danger mr-auto min-w-0">
            {error}
          </p>
        ) : (
          reason && <p className="caption-style text-subtle mr-auto min-w-0">{reason}</p>
        )}
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" disabled={busy || !contact || !source} onClick={() => void create()}>
          {busy ? "Creating…" : "Create"}
        </Button>
      </DialogFooter>
    </>
  );
}
