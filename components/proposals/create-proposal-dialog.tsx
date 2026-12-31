"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/_ui/dialog";
import { Input } from "@/components/_ui/input";
import { recordSelectClass } from "@/components/crm/record-form";
import { createProposalAction } from "@/app/(crm)/proposals/actions";
import { useRecipient, type CompanyOption } from "@/components/proposals/use-recipient";
import type { Product } from "@/lib/proposals/catalogue";
import { BILLING_LABELS, formatMoney, totalLabel, totalsOf, type Currency } from "@/lib/proposals/model";
import { reloadIfStaleDeploy } from "@/lib/stale-deploy";
import { cn } from "@/lib/utils";

export default function CreateProposalDialog({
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

function CreateForm({ company: preset, contactId, onClose }: { company: CompanyOption | null; contactId: string | null; onClose: () => void }) {
  const router = useRouter();
  const { company, query, setQuery, results, chooseCompany, pickFromSearch, contacts, loading, contact, setContact, person, templates, products, blocker, error, setError } =
    useRecipient(preset, contactId);
  const [templateId, setTemplateId] = useState("");
  const [currency, setCurrency] = useState<Currency>("GBP");
  const [chosen, setChosen] = useState<Record<string, number>>({});
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);

  const offered = templates?.filter((item) => item.kind === "proposal") ?? null;
  const template = offered?.find((item) => item.id === templateId) ?? offered?.[0] ?? null;
  const priceIn = (product: Product, money: Currency) => (money === "GBP" ? product.priceGbp : product.priceUsd);
  const priceOf = (product: Product) => priceIn(product, currency);

  function changeCurrency(next: Currency) {
    setCurrency(next);
    setChosen((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([id]) => {
          const product = products.find((item) => item.id === id);
          return product ? priceIn(product, next) !== null : false;
        }),
      ),
    );
  }

  const items = products
    .filter((product) => chosen[product.id])
    .map((product) => ({ productId: product.id, name: product.name, description: "", billing: product.billing, unitPrice: priceOf(product) ?? 0, quantity: chosen[product.id] }));
  const total = totalLabel(totalsOf(items), currency);

  async function create() {
    if (!company || !person || !template) return;
    setBusy(true);
    setError(null);
    let result: Awaited<ReturnType<typeof createProposalAction>>;
    try {
      result = await createProposalAction({
        templateId: template.id,
        companyId: company.id,
        contactId: person,
        currency,
        items: items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
        title: title.trim() || undefined,
      });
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
    router.push(`/proposals/${result.data}`);
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>New proposal</DialogTitle>
      </DialogHeader>
      <div className="flex max-h-[65dvh] flex-col gap-5 overflow-y-auto px-6 py-5">
        {company ? (
          <div className="flex items-center justify-between gap-3">
            <span className="flex flex-col">
              <span className="caption-style text-subtle">Company</span>
              <span className="text-[14px]">{company.name}</span>
            </span>
            {!preset && (
              <Button variant="ghost" size="sm" onClick={() => chooseCompany(null)}>
                Change
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="proposal-company" className="caption-style text-subtle">
              Company
            </label>
            <Input
              id="proposal-company"
              value={query}
              placeholder="Search companies"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                pickFromSearch();
              }}
              autoFocus
            />
            {results.length > 0 && (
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
        )}

        {company && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="proposal-contact" className="caption-style text-subtle">
              Contact
            </label>
            {contacts.length === 0 ? (
              <p className="caption-style text-subtle">{loading ? "Loading…" : "No contacts"}</p>
            ) : (
              <select id="proposal-contact" value={contact} onChange={(event) => setContact(event.target.value)} className={recordSelectClass}>
                {contacts.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                    {item.jobTitle ? `, ${item.jobTitle}` : ""}
                    {item.email ? "" : " (no email)"}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        <fieldset className="flex flex-col gap-2">
          <legend className="caption-style text-subtle pb-1.5">Template</legend>
          {offered && offered.length === 0 && <p className="caption-style text-subtle">No active templates. Activate one in Templates.</p>}
          <div className="grid gap-2 sm:grid-cols-2">
            {(offered ?? []).map((item) => (
              <label
                key={item.id}
                className={cn(
                  "border-line-strong has-[:focus-visible]:ring-ring/60 flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-[14px] has-[:focus-visible]:ring-2",
                  template?.id === item.id && "border-primary bg-[var(--tag-purple-bg)]",
                )}
              >
                <input type="radio" name="proposal-template" className="sr-only" checked={template?.id === item.id} onChange={() => setTemplateId(item.id)} />
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
              </label>
            ))}
          </div>
        </fieldset>

        {template && (
          <fieldset className="flex flex-col gap-2">
            <legend className="sr-only">Products</legend>
            <div className="flex items-center justify-between gap-3">
              <span aria-hidden className="caption-style text-subtle">
                Products
              </span>
              <select aria-label="Currency" value={currency} onChange={(event) => changeCurrency(event.target.value as Currency)} className={cn(recordSelectClass, "h-8 w-auto")}>
                <option value="GBP">Pounds (£)</option>
                <option value="USD">Dollars ($)</option>
              </select>
            </div>
            {products.length === 0 && <p className="caption-style text-subtle">No products. Add them in Products.</p>}
            <ul className="border-border flex flex-col rounded-xl border">
              {products.map((product) => {
                const price = priceOf(product);
                const on = Boolean(chosen[product.id]);
                return (
                  <li key={product.id} className="flex items-center gap-3 px-3 py-2.5">
                    <label className={cn("flex min-w-0 flex-1 cursor-pointer items-center gap-3", price === null && "cursor-not-allowed opacity-50")}>
                      <input
                        type="checkbox"
                        disabled={price === null}
                        checked={on}
                        onChange={(event) => setChosen((current) => ({ ...current, [product.id]: event.target.checked ? 1 : 0 }))}
                        className="size-4"
                      />
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate text-[14px]">{product.name}</span>
                        <span className="caption-style text-subtle">
                          {price === null ? `No ${currency === "GBP" ? "pound" : "dollar"} price` : `${formatMoney(price, currency)} ${BILLING_LABELS[product.billing].toLowerCase()}`}
                        </span>
                      </span>
                    </label>
                    {on && (
                      <Input
                        aria-label={`Quantity of ${product.name}`}
                        type="number"
                        min={1}
                        value={chosen[product.id]}
                        onChange={(event) => setChosen((current) => ({ ...current, [product.id]: Math.max(1, Number(event.target.value) || 1) }))}
                        className="w-20"
                      />
                    )}
                  </li>
                );
              })}
            </ul>
            {total && <p className="caption-style text-subtle">Total: {total}</p>}
          </fieldset>
        )}

        <div className="flex flex-col gap-1.5">
          <label htmlFor="proposal-title" className="caption-style text-subtle">
            Title (optional)
          </label>
          <Input
            id="proposal-title"
            value={title}
            maxLength={200}
            placeholder={`Proposal for ${company?.name ?? "the company"}`}
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
      </div>
      <DialogFooter>
        {error ? (
          <p role="alert" className="caption-style text-danger mr-auto min-w-0">
            {error}
          </p>
        ) : (
          blocker && <p className="caption-style text-subtle mr-auto min-w-0">{blocker}</p>
        )}
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" disabled={busy || !company || !person || !template} onClick={() => void create()}>
          {busy ? "Creating…" : "Create"}
        </Button>
      </DialogFooter>
    </>
  );
}
