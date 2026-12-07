"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import { Checkbox } from "@/components/_ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/_ui/dialog";
import Field from "@/components/_ui/field";
import { Input } from "@/components/_ui/input";
import { NativeSelect } from "@/components/_ui/native-select";
import { Radio } from "@/components/_ui/radio";
import { Textarea } from "@/components/_ui/textarea";
import { aiFieldEditImpactAction, aiFieldScopeCountsAction, saveAiFieldAction } from "@/app/(crm)/ai-fields";
import {
  AI_FIELD_LABEL_MAX,
  AI_FIELD_OBJECT_LABELS,
  AI_FIELD_READ_LABELS,
  AI_FIELD_READS,
  AI_FIELD_OPTION_MAX,
  AI_FIELD_OPTIONS_MAX,
  AI_FIELD_REFRESH,
  AI_FIELD_REFRESH_LABELS,
  costHint,
  DECISION_COST,
  looksLikeStaff,
  money,
  TASK_COST,
  usesDecisions,
  type AiField,
  type AiFieldKind,
  type AiFieldObject,
  type AiFieldRead,
  type AiFieldRefresh,
  type AiFieldSource,
  type CompanyView,
} from "@/lib/ai-fields/types";
import { cn } from "@/lib/utils";
import PlusIcon from "@/public/assets/images/_common/plus.svg";
import XIcon from "@/public/assets/images/companies/detail/x.svg";

const TYPES: { value: AiFieldKind; label: string }[] = [
  { value: "yes_no", label: "Yes or no" },
  { value: "number", label: "Number" },
  { value: "text", label: "Short text" },
  { value: "pick", label: "Pick from list" },
  { value: "date", label: "Date" },
];

const SOURCES: { value: AiFieldSource; label: string }[] = [
  { value: "web", label: "Web" },
  { value: "conversations", label: "Conversations" },
];

type Counts = { all: number; fit: number; views: Record<string, number> };

type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  field?: AiField | null;
  views: CompanyView[];
  showOn?: AiFieldObject;
  from?: AiFieldSource;
  onSaved?: (field: AiField) => void;
};

type OptionRow = { key: number; value: string };

const DELETED_VIEW = "view:deleted";

function scopeValue(field: AiField | null | undefined, views: CompanyView[]) {
  if (!field) return "all";
  if (field.scope === "view") return field.scopeViewId && views.some((view) => view.id === field.scopeViewId) ? `view:${field.scopeViewId}` : DELETED_VIEW;
  return field.scope === "fit" ? "fit" : "all";
}

type Impact = { web: number; manual: number };

function cleanedOptions(rows: OptionRow[]) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    const option = row.value.replace(/\s+/g, " ").trim();
    if (!option || seen.has(option.toLowerCase())) continue;
    seen.add(option.toLowerCase());
    out.push(option);
  }
  return out;
}

function plural(count: number, one: string, many: string) {
  return `${count.toLocaleString("en-GB")} ${count === 1 ? one : many}`;
}

export function editHint(
  field: Pick<AiField, "kind" | "options" | "multiple" | "question"> & Partial<Pick<AiField, "source" | "reads">>,
  next: { kind: AiFieldKind; options: string[]; multiple: boolean; question: string; reads?: AiFieldRead[] },
  impact: Impact,
) {
  const typeChanged = field.kind !== next.kind;
  const optionsChanged = !typeChanged && next.kind === "pick" && (field.multiple !== next.multiple || field.options.join("\n") !== next.options.join("\n"));
  const questionChanged = field.question.replace(/\s+/g, " ").trim() !== next.question.replace(/\s+/g, " ").trim();
  if (field.source === "conversations") {
    if (optionsChanged) return impact.web > 0 ? `Checks ${plural(impact.web, "answer", "answers")} again. Answers that no longer fit are cleared.` : null;
    if (typeChanged) return impact.web > 0 ? `Clears ${plural(impact.web, "answer", "answers")} and checks again. Hand-set answers are kept if they still fit.` : null;
    const changed = questionChanged || field.reads?.join() !== next.reads?.join();
    return changed && impact.web > 0 ? `Checks ${plural(impact.web, "answer", "answers")} again. Hand-set answers stay as they are.` : null;
  }
  const amount = impact.web * (usesDecisions(next.kind) ? DECISION_COST : TASK_COST);
  const cost = amount > 0 && amount < 0.01 ? money(amount) : `about ${money(amount)}`;
  const web = plural(impact.web, "web answer", "web answers");
  const kept = impact.manual === 0 ? "" : impact.manual === 1 ? " The hand-set answer is kept if it still fits." : " Hand-set answers are kept if they still fit.";
  if (typeChanged || optionsChanged) {
    if (impact.web === 0 && impact.manual === 0) return null;
    const checks = impact.web > 0 ? `Clears ${web} and rechecks them (${cost}).` : "Rechecks its companies.";
    return `${checks}${kept}`;
  }
  if (questionChanged && impact.web > 0) return `Rechecks ${web} (${cost}). Hand-set answers stay as they are.`;
  return null;
}

function Choice({ name, value, label, checked, onChange }: { name: string; value: string; label: string; checked: boolean; onChange: () => void }) {
  return (
    <label
      className={cn(
        "border-border flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors duration-150 ease-power3-out",
        checked && "border-line-strong bg-white/[0.04]",
      )}
    >
      <Radio name={name} value={value} checked={checked} onChange={onChange} className="mt-0.5" />
      <span className="ui-style text-foreground min-w-0">{label}</span>
    </label>
  );
}

function FieldForm({ field, views, showOn, from, onDone, onCancel }: { field: AiField | null; views: CompanyView[]; showOn: AiFieldObject; from?: AiFieldSource; onDone: (field: AiField) => void; onCancel: () => void }) {
  const ids = {
    question: useId(),
    label: useId(),
    scope: useId(),
    many: useId(),
    size: useId(),
    options: useId(),
    object: useId(),
    reads: useId(),
  };
  const [source, setSource] = useState<AiFieldSource>(field?.source ?? from ?? "web");
  const [object, setObject] = useState<AiFieldObject>(field?.source === "conversations" ? field.object : showOn);
  const [reads, setReads] = useState<AiFieldRead[]>(field?.source === "conversations" ? field.reads : [...AI_FIELD_READS]);
  const conversations = source === "conversations";
  const [question, setQuestion] = useState(field?.question ?? "");
  const [kind, setKind] = useState<AiFieldKind>(field?.kind ?? "yes_no");
  const [options, setOptions] = useState<OptionRow[]>(() =>
    (field?.options.length ? field.options : ["", ""]).map((value, index) => ({ key: index, value })),
  );
  const [nextKey, setNextKey] = useState(() => Math.max(2, field?.options.length ?? 0));
  const [multiple, setMultiple] = useState(field?.multiple ?? false);
  const [label, setLabel] = useState(field?.label ?? "");
  const [scope, setScope] = useState(() => scopeValue(field, views));
  const [impact, setImpact] = useState<Impact | null>(null);
  const optionRefs = useRef(new Map<number, HTMLInputElement>());
  const focusKey = useRef<number | null>(null);
  const [refresh, setRefresh] = useState<AiFieldRefresh>(field?.refresh ?? "monthly");
  const [fillsSize, setFillsSize] = useState<boolean | null>(field ? field.fillsSize : null);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);

  useEffect(() => {
    let live = true;
    void aiFieldScopeCountsAction()
      .then((result) => {
        if (live && !("error" in result)) setCounts(result);
      })
      .catch(() => undefined);
    if (field) {
      void aiFieldEditImpactAction(field.id)
        .then((result) => {
          if (live && !("error" in result)) setImpact(result);
        })
        .catch(() => undefined);
    }
    return () => {
      live = false;
    };
  }, [field]);

  useEffect(() => {
    if (focusKey.current === null) return;
    optionRefs.current.get(focusKey.current)?.focus();
    focusKey.current = null;
  }, [options]);

  const sizeTicked = fillsSize ?? looksLikeStaff(label, question);
  const scopeCount = !counts ? null : scope === "all" ? counts.all : scope === "fit" ? counts.fit : (counts.views[scope.slice(5)] ?? 0);
  const changeHint = field && impact ? editHint(field, { kind, options: kind === "pick" ? cleanedOptions(options) : [], multiple: kind === "pick" && multiple, question, reads }, impact) : null;
  const hint = conversations ? { text: "Checked after each new call, note or reply." } : scopeCount === null ? null : costHint(kind, scopeCount, refresh);
  const count = (value: number | undefined) => (value === undefined ? "" : ` (${value.toLocaleString("en-GB")})`);

  function updateOption(key: number, value: string) {
    setOptions((rows) => rows.map((row) => (row.key === key ? { ...row, value } : row)));
  }

  function addOption(after?: number) {
    const key = nextKey;
    focusKey.current = key;
    setOptions((rows) => {
      const index = after === undefined ? rows.length : rows.findIndex((row) => row.key === after) + 1;
      return [...rows.slice(0, index), { key, value: "" }, ...rows.slice(index)];
    });
    setNextKey((current) => current + 1);
  }

  function optionKeyDown(event: KeyboardEvent<HTMLInputElement>, key: number) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (options.length < AI_FIELD_OPTIONS_MAX) addOption(key);
  }

  function refreshKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const index = (AI_FIELD_REFRESH.indexOf(refresh) + step + AI_FIELD_REFRESH.length) % AI_FIELD_REFRESH.length;
    setRefresh(AI_FIELD_REFRESH[index]);
    const group = event.currentTarget.parentElement;
    group?.querySelectorAll<HTMLButtonElement>("[role=radio]")[index]?.focus();
  }

  async function save() {
    setSaving(true);
    setError(null);
    const viewId = scope.startsWith("view:") ? scope.slice(5) : null;
    if (!conversations && scope === DELETED_VIEW) {
      setSaving(false);
      setError({ message: "The saved view was deleted. Choose other companies.", field: "scopeViewId" });
      return;
    }
    const result = await saveAiFieldAction({
      id: field?.id,
      source,
      object: conversations ? object : "company",
      reads: conversations ? reads : [],
      label,
      question,
      kind,
      options: kind === "pick" ? options.map((row) => row.value) : [],
      multiple: kind === "pick" && multiple,
      scope: viewId ? "view" : scope,
      scopeViewId: viewId,
      refresh,
      fillsSize: kind === "number" ? sizeTicked : false,
    });
    setSaving(false);
    if ("error" in result) {
      setError({ message: result.error, field: result.field });
      return;
    }
    onDone(result.field);
  }

  const fieldError = (name: string) => (error?.field === name ? error.message : undefined);
  const general = error && !["question", "label", "options", "scopeViewId", "kind", "reads"].includes(error.field ?? "") ? error.message : null;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>{field ? "Edit AI field" : "Add AI field"}</DialogTitle>
      </DialogHeader>
      <div className="flex flex-col gap-5 px-5 py-5 sm:px-6">
        <Field label="Question" htmlFor={ids.question} error={fieldError("question")}>
          <Textarea
            id={ids.question}
            rows={2}
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder={conversations ? "Are they thinking of doing this work themselves?" : "Does this agency sell GEO or AI search work to its clients?"}
            maxLength={1000}
            required
          />
        </Field>
        {!field && !from && (
          <fieldset className="flex flex-col gap-2">
            <legend className="caption-style text-subtle mb-2">Answer from</legend>
            <div className="grid grid-cols-2 gap-2">
              {SOURCES.map((item) => (
                <Choice
                  key={item.value}
                  name="source"
                  value={item.value}
                  label={item.label}
                  checked={item.value === source}
                  onChange={() => {
                    setSource(item.value);
                    if (item.value === "web" && kind === "date") setKind("yes_no");
                  }}
                />
              ))}
            </div>
          </fieldset>
        )}
        {conversations && (
          <fieldset className="flex flex-col gap-2">
            <legend className="caption-style text-subtle mb-2">Read</legend>
            {AI_FIELD_READS.map((read) => (
              <label key={read} htmlFor={`${ids.reads}-${read}`} className="caption-style text-soft flex w-fit cursor-pointer items-center gap-2">
                <Checkbox
                  id={`${ids.reads}-${read}`}
                  checked={reads.includes(read)}
                  onCheckedChange={(ticked) => setReads((current) => AI_FIELD_READS.filter((item) => (item === read ? ticked === true : current.includes(item))))}
                />
                {AI_FIELD_READ_LABELS[read]}
              </label>
            ))}
            {fieldError("reads") && (
              <span role="alert" className="caption-style text-danger">
                {fieldError("reads")}
              </span>
            )}
          </fieldset>
        )}
        <fieldset className="flex flex-col gap-2">
          <legend className="caption-style text-subtle mb-2">Answer</legend>
          <div className="grid grid-cols-2 gap-2">
            {TYPES.filter((item) => conversations || item.value !== "date").map((item) => (
              <Choice key={item.value} name="answer" value={item.value} label={item.label} checked={item.value === kind} onChange={() => setKind(item.value)} />
            ))}
          </div>
          {fieldError("kind") && (
            <span role="alert" className="caption-style text-danger">
              {fieldError("kind")}
            </span>
          )}
        </fieldset>
        {kind === "pick" && (
          <fieldset className="flex flex-col gap-2">
            <legend className="caption-style text-subtle mb-2">Options</legend>
            {options.map((row, index) => (
              <div key={row.key} className="flex items-center gap-2">
                <label htmlFor={`${ids.options}-${row.key}`} className="sr-only">
                  Option {index + 1}
                </label>
                <Input
                  id={`${ids.options}-${row.key}`}
                  ref={(element) => {
                    if (element) optionRefs.current.set(row.key, element);
                    else optionRefs.current.delete(row.key);
                  }}
                  value={row.value}
                  maxLength={AI_FIELD_OPTION_MAX}
                  enterKeyHint="next"
                  onChange={(event) => updateOption(row.key, event.target.value)}
                  onKeyDown={(event) => optionKeyDown(event, row.key)}
                  placeholder={`Option ${index + 1}`}
                />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove ${row.value || `option ${index + 1}`}`}
                  disabled={options.length <= 2}
                  onClick={() => setOptions((rows) => rows.filter((item) => item.key !== row.key))}
                >
                  <XIcon aria-hidden className="size-3.5" />
                </Button>
              </div>
            ))}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor={ids.many} className="caption-style text-soft flex cursor-pointer items-center gap-2">
                <Checkbox id={ids.many} checked={multiple} onCheckedChange={(value) => setMultiple(value === true)} />
                Allow more than one
              </label>
              <Button variant="ghost" size="sm" onClick={() => addOption()} disabled={options.length >= AI_FIELD_OPTIONS_MAX}>
                <PlusIcon aria-hidden className="size-3" />
                Add option
              </Button>
            </div>
            {fieldError("options") && (
              <span role="alert" className="caption-style text-danger">
                {fieldError("options")}
              </span>
            )}
          </fieldset>
        )}
        {kind === "number" && !conversations && (
          <label htmlFor={ids.size} className="caption-style text-soft flex cursor-pointer items-start gap-2">
            <Checkbox id={ids.size} checked={sizeTicked} onCheckedChange={(value) => setFillsSize(value === true)} className="mt-px" />
            <span>Fill Size when it&apos;s empty</span>
          </label>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Column name" htmlFor={ids.label} error={fieldError("label")}>
            <Input id={ids.label} value={label} maxLength={AI_FIELD_LABEL_MAX} onChange={(event) => setLabel(event.target.value)} placeholder={conversations ? "Might do in-house" : "Sells GEO"} required />
          </Field>
          {conversations ? (
            !field && (
              <Field label="Show on" htmlFor={ids.object}>
                <NativeSelect id={ids.object} value={object} onChange={(event) => setObject(event.target.value as AiFieldObject)}>
                  <option value="opportunity">{AI_FIELD_OBJECT_LABELS.opportunity}</option>
                  <option value="company">{AI_FIELD_OBJECT_LABELS.company}</option>
                </NativeSelect>
              </Field>
            )
          ) : (
            <Field label="Companies" htmlFor={ids.scope} error={fieldError("scopeViewId")}>
              <NativeSelect id={ids.scope} value={scope} onChange={(event) => setScope(event.target.value)}>
                {scope === DELETED_VIEW && (
                  <option value={DELETED_VIEW} disabled>
                    Deleted view, choose another
                  </option>
                )}
                <option value="all">All with a website{count(counts?.all)}</option>
                <option value="fit">Fit Good or better{count(counts?.fit)}</option>
                {views.map((view) => (
                  <option key={view.id} value={`view:${view.id}`}>
                    View: {view.name}
                    {count(counts?.views[view.id])}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          )}
        </div>
        {!conversations && (
          <fieldset className="flex flex-col gap-2">
            <legend className="caption-style text-subtle mb-2">Refresh</legend>
            <span role="radiogroup" aria-label="Refresh" className="flex w-fit max-w-full flex-wrap items-center rounded-full bg-white/[0.04] p-0.5">
              {AI_FIELD_REFRESH.map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={option === refresh}
                  tabIndex={option === refresh ? 0 : -1}
                  onClick={() => setRefresh(option)}
                  onKeyDown={refreshKeyDown}
                  className={cn(
                    "caption-style cursor-pointer rounded-full px-3 py-1.5 whitespace-nowrap outline-none transition-colors duration-150 ease-power3-out focus-visible:ring-2 focus-visible:ring-ring/60",
                    option === refresh ? "bg-muted text-foreground shadow-[inset_0px_0px_0px_1px_rgba(255,255,255,0.06)]" : "text-subtle hover:text-foreground",
                  )}
                >
                  {AI_FIELD_REFRESH_LABELS[option]}
                </button>
              ))}
            </span>
          </fieldset>
        )}
        <div role="status" className="flex flex-col gap-1 rounded-lg bg-white/[0.04] px-3 py-2.5">
          {changeHint && <span className="ui-style text-foreground">{changeHint}</span>}
          {hint ? (
            <span className="ui-style text-foreground">{hint.text}</span>
          ) : (
            <span className="caption-style text-subtle">Counting companies…</span>
          )}
        </div>
        {general && (
          <p role="alert" className="caption-style text-danger">
            {general}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" type="submit" disabled={saving}>
          {saving ? "Saving…" : field ? "Save" : "Save and fill"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export default function AiFieldDialog({ open, onOpenChange, field, views, showOn = "opportunity", from, onSaved }: DialogProps) {
  const router = useRouter();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px]" aria-describedby={undefined}>
        <FieldForm
          key={field?.id ?? "new"}
          field={field ?? null}
          views={views}
          showOn={showOn}
          from={from}
          onCancel={() => onOpenChange(false)}
          onDone={(saved) => {
            onSaved?.(saved);
            onOpenChange(false);
            router.refresh();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
