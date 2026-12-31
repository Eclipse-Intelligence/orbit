"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/_ui/dialog";
import { Input } from "@/components/_ui/input";
import { recordSelectClass } from "@/components/crm/record-form";
import { useDocPicks } from "@/components/crm/task-doc-picker";
import { createAgreementAction, createProposalAction } from "@/app/(crm)/proposals/actions";
import { useRecipient, type CompanyOption } from "@/components/proposals/use-recipient";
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
  company,
  contactId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  company?: CompanyOption | null;
  contactId?: string | null;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[600px]" aria-describedby={undefined}>{open && <CreateForm company={company ?? null} contactId={contactId ?? null} onClose={() => onOpenChange(false)} />}</DialogContent>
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

function CreateForm({ company: preset, contactId, onClose }: { company: CompanyOption | null; contactId: string | null; onClose: () => void }) {
  const router = useRouter();
  const { company, query, setQuery, results, chooseCompany, pickFromSearch, contacts, loading, contact, setContact, person, templates, blocker, error, setError } = useRecipient(preset, contactId);
  const [docQuery, setDocQuery] = useState("");
  const [source, setSource] = useState<Source | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const found = useDocPicks(docQuery, null);
  const picked = source?.kind === "doc" ? source.doc : null;
  const listed = (found.docs ?? []).slice(0, DOCS_SHOWN);
  const docs = picked && !listed.some((doc) => doc.id === picked.id) ? [picked, ...listed] : listed;
  const ndas = (templates ?? []).filter((item) => item.kind === "nda");
  const notice = found.docs || found.failed ? (docPickNotice(docQuery, found.docs, found.failed) ?? (docs.length === 0 ? "No docs" : null)) : "Loading…";
  const suggested = `${source?.kind === "template" ? "NDA" : "Agreement"} with ${company?.name ?? "the company"}`;
  const reason = blocker ?? (source ? null : "Choose a doc or an NDA template.");

  async function create() {
    if (!company || !person || !source) return;
    setBusy(true);
    setError(null);
    const who = { companyId: company.id, contactId: person, title: title.trim() || undefined };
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
        <div className="grid gap-x-4 gap-y-5 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <label htmlFor="agreement-company" className="caption-style text-subtle">
              Company
            </label>
            <Input
              id="agreement-company"
              value={company?.name ?? query}
              placeholder="Search companies"
              autoComplete="off"
              readOnly={Boolean(preset)}
              autoFocus={!preset}
              onChange={(event) => {
                if (company) chooseCompany(null);
                setQuery(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || company) return;
                event.preventDefault();
                pickFromSearch();
              }}
            />
            {!company && results.length > 0 && (
              <ul className="border-border flex flex-col rounded-lg border">
                {results.slice(0, 6).map((row) => (
                  <li key={row.id}>
                    <button type="button" onClick={() => chooseCompany(row)} className="w-full cursor-pointer px-3 py-2 text-left text-[14px] hover:bg-white/5">
                      {row.name}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <label htmlFor="agreement-contact" className="caption-style text-subtle">
              Contact
            </label>
            <select id="agreement-contact" value={contact} disabled={contacts.length === 0} onChange={(event) => setContact(event.target.value)} className={recordSelectClass}>
              {contacts.length === 0 && <option value="">{!company ? "" : loading ? "Loading…" : "No contacts"}</option>}
              {contacts.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                  {item.jobTitle ? `, ${item.jobTitle}` : ""}
                  {item.email ? "" : " (no email)"}
                </option>
              ))}
            </select>
          </div>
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
        <Button variant="primary" disabled={busy || !company || !person || !source} onClick={() => void create()}>
          {busy ? "Creating…" : "Create"}
        </Button>
      </DialogFooter>
    </>
  );
}
