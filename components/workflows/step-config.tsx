"use client";

import { useRef, useState } from "react";
import Button from "@/components/_ui/button";
import { Checkbox } from "@/components/_ui/checkbox";
import { Input } from "@/components/_ui/input";
import { NativeSelect } from "@/components/_ui/native-select";
import { Textarea } from "@/components/_ui/textarea";
import { recordSelectClass } from "@/components/crm/record-form";
import TemplateField from "@/components/workflows/template-field";
import Switch from "@/components/_ui/switch";
import {
  AI_MODELS,
  aiModelId,
  AI_OUTPUT_TYPES,
  AT_ONCE_DEFAULT,
  AT_ONCE_MAX,
  CONDITION_OPS,
  FIELD_OPTIONS,
  FIND_LIMIT,
  FIND_LIMIT_PARALLEL,
  LOOP_ITEMS_MAX,
  loopAtOnce,
  type Step,
} from "@/lib/workflows/definition";
import type { AiFieldOption, Condition, VariableOption } from "@/lib/workflows/variables";
import { cn } from "@/lib/utils";

export type BuilderOptions = {
  boards: { id: string; name: string; stages: { id: string; name: string }[] }[];
  salesPipelineId: string;
  salesStages: { id: string; name: string }[];
  members: { id: string; name: string }[];
  lifecycles: { value: string; label: string }[];
  proposalTemplates: { id: string; name: string }[];
  products: { id: string; name: string; priceGbp: number | null; priceUsd: number | null }[];
  aiFields?: AiFieldOption[];
  chatRooms?: { id: string; name: string }[];
  senders?: { email: string; primary: boolean }[];
  campaigns?: { id: string; name: string; channel: "email" | "linkedin" }[];
  liveCampaigns?: { id: string; name: string; channel: "email" | "linkedin" }[];
  triggerCampaigns?: { id: string; name: string; channel: "email" | "linkedin" }[];
};

export function matchLifecycleOption(options: BuilderOptions["lifecycles"], value: string) {
  const lower = value.trim().toLowerCase();
  return options.find((option) => option.value.toLowerCase() === lower || option.label.toLowerCase() === lower)?.value ?? "";
}

type Output = { key: string; type: string; description?: string; choices?: string[] };

type Question = { key: string; type: string; question: string; options?: string[] };

const OP_LABELS: Record<string, string> = {
  is: "is",
  is_not: "is not",
  contains: "contains",
  not_contains: "doesn't contain",
  is_empty: "is empty",
  is_not_empty: "is not empty",
  greater_than: "is more than",
  less_than: "is less than",
};

const NAMED_ROOM = "named";

const TYPE_LABELS: Record<string, string> = { text: "Text", number: "Number", boolean: "Yes or no", list: "List", choice: "One of" };

const QUESTION_TYPES = [
  { value: "yes_no", label: "Yes or no" },
  { value: "choice", label: "Pick one" },
  { value: "score", label: "Score" },
];

function questionHint(question: Question) {
  const key = question.key || "answer";
  if (question.type === "choice") return `${key}: the option, or empty if unclear. ${key}Confidence: 0 to 100.`;
  if (question.type === "score") {
    const top = Math.max((question.options ?? []).filter((option) => option.trim()).length - 1, 1);
    return `${key}: 0 (first level) to ${top} (last), to one decimal.`;
  }
  return `${key}: how likely it's true, 0 to 100.`;
}

function Select({
  id,
  label,
  value,
  onChange,
  children,
  className,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <label htmlFor={id} className="caption-style text-subtle">
        {label}
      </label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className={recordSelectClass}>
        {children}
      </select>
    </div>
  );
}

function str(value: unknown) {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function PersonSelect({ id, label, value, onChange, options }: { id: string; label: string; value: string; onChange: (value: string) => void; options: BuilderOptions }) {
  return (
    <Select id={id} label={label} value={value || "owner"} onChange={onChange}>
      <option value="owner">Me</option>
      <option value="record_owner">The record&apos;s owner</option>
      {options.members.map((member) => (
        <option key={member.id} value={member.id}>
          {member.name}
        </option>
      ))}
    </Select>
  );
}

function Conditions({ step, update, variables }: { step: Step; update: (config: Record<string, unknown>) => void; variables: VariableOption[] }) {
  const conditions = (Array.isArray(step.config.conditions) ? step.config.conditions : []) as Condition[];
  const set = (next: Condition[]) => update({ ...step.config, conditions: next });
  return (
    <div className="flex flex-col gap-3">
      {conditions.length > 1 && (
        <Select id={`${step.id}-match`} label="Match" value={str(step.config.match) || "all"} onChange={(value) => update({ ...step.config, match: value })} className="sm:w-56">
          <option value="all">All of these</option>
          <option value="any">Any of these</option>
        </Select>
      )}
      {conditions.map((condition, index) => (
        <div key={index} className="border-border flex flex-col gap-2 rounded-lg border p-3">
          <Select
            id={`${step.id}-left-${index}`}
            label="When"
            value={condition.left}
            onChange={(value) => set(conditions.map((item, at) => (at === index ? { ...item, left: value } : item)))}
          >
            <option value="">Choose a field…</option>
            {condition.left && !variables.some((option) => `{{${option.path}}}` === condition.left) && (
              <option value={condition.left}>{condition.left}</option>
            )}
            {[...new Set(variables.map((option) => option.group))].map((group) => (
              <optgroup key={group} label={group}>
                {variables
                  .filter((option) => option.group === group)
                  .map((option) => (
                    <option key={option.path} value={`{{${option.path}}}`}>
                      {option.label}
                    </option>
                  ))}
              </optgroup>
            ))}
          </Select>
          <div className="flex flex-col gap-2">
            <Select
              id={`${step.id}-op-${index}`}
              label="Check"
              value={condition.op}
              onChange={(value) => set(conditions.map((item, at) => (at === index ? { ...item, op: value as Condition["op"] } : item)))}
            >
              {CONDITION_OPS.map((op) => (
                <option key={op} value={op}>
                  {OP_LABELS[op]}
                </option>
              ))}
            </Select>
            {condition.op !== "is_empty" && condition.op !== "is_not_empty" && (
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <label htmlFor={`${step.id}-right-${index}`} className="caption-style text-subtle">
                  Compared with
                </label>
                <Input
                  id={`${step.id}-right-${index}`}
                  value={condition.right ?? ""}
                  onChange={(event) => set(conditions.map((item, at) => (at === index ? { ...item, right: event.target.value } : item)))}
                />
              </div>
            )}
            {conditions.length > 1 && (
              <Button variant="ghost" size="sm" className="self-start" onClick={() => set(conditions.filter((_, at) => at !== index))}>
                Remove
              </Button>
            )}
          </div>
        </div>
      ))}
      <Button variant="ghost" size="sm" className="self-start" onClick={() => set([...conditions, { left: "", op: "is", right: "" }])}>
        Add condition
      </Button>
    </div>
  );
}

function Outputs({ step, update }: { step: Step; update: (config: Record<string, unknown>) => void }) {
  const outputs = (Array.isArray(step.config.outputs) ? step.config.outputs : []) as Output[];
  const set = (next: Output[]) => update({ ...step.config, outputs: next });
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="caption-style text-subtle pb-1.5">Answers</legend>
      {outputs.map((output, index) => (
        <div key={index} className="border-border flex flex-col gap-2 rounded-lg border p-3">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
            <Input
              aria-label="Field name"
              placeholder="field_name"
              value={output.key}
              onChange={(event) =>
                set(outputs.map((item, at) => (at === index ? { ...item, key: event.target.value.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 40) } : item)))
              }
            />
            <select
              aria-label="Type"
              value={output.type}
              onChange={(event) => set(outputs.map((item, at) => (at === index ? { ...item, type: event.target.value } : item)))}
              className={cn(recordSelectClass, "w-32")}
            >
              {AI_OUTPUT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {TYPE_LABELS[type]}
                </option>
              ))}
            </select>
            <Input
              aria-label="What it should contain"
              placeholder="What it should contain"
              value={output.description ?? ""}
              onChange={(event) => set(outputs.map((item, at) => (at === index ? { ...item, description: event.target.value } : item)))}
              className="col-span-2"
            />
          </div>
          {outputs.length > 1 && (
            <Button variant="ghost" size="sm" className="self-start" onClick={() => set(outputs.filter((_, at) => at !== index))}>
              Remove
            </Button>
          )}
          {output.type === "choice" && (
            <Input
              aria-label="Choices, separated by commas"
              placeholder="Choices, separated by commas"
              value={(output.choices ?? []).join(", ")}
              onChange={(event) =>
                set(outputs.map((item, at) => (at === index ? { ...item, choices: event.target.value.split(",").map((choice) => choice.trimStart()) } : item)))
              }
            />
          )}
        </div>
      ))}
      <Button variant="ghost" size="sm" className="self-start" onClick={() => set([...outputs, { key: "", type: "text", description: "" }])}>
        Add answer
      </Button>
    </fieldset>
  );
}

function Questions({ step, update, variables }: { step: Step; update: (config: Record<string, unknown>) => void; variables: VariableOption[] }) {
  const questions = (Array.isArray(step.config.questions) ? step.config.questions : []) as Question[];
  const [ids, setIds] = useState(() => questions.map((_, index) => `question-${index}`));
  const nextId = useRef(questions.length);
  const rowKeys = questions.map((_, index) => ids[index] ?? `extra-${index}`);
  const set = (next: Question[]) => update({ ...step.config, questions: next });
  const change = (index: number, patch: Partial<Question>) => set(questions.map((item, at) => (at === index ? { ...item, ...patch } : item)));
  const add = () => {
    setIds([...rowKeys, `question-${nextId.current++}`]);
    set([...questions, { key: "", type: "yes_no", question: "" }]);
  };
  const remove = (index: number) => {
    setIds(rowKeys.filter((_, at) => at !== index));
    set(questions.filter((_, at) => at !== index));
  };
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="caption-style text-subtle pb-1.5">Questions</legend>
      {questions.map((question, index) => (
        <div key={rowKeys[index]} className="border-border flex flex-col gap-2 rounded-lg border p-3">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
            <Input
              aria-label="Answer name"
              placeholder="answer_name"
              value={question.key}
              onChange={(event) => change(index, { key: event.target.value.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 40) })}
            />
            <NativeSelect aria-label="Type" value={question.type} onChange={(event) => change(index, { type: event.target.value })} className="w-32">
              {QUESTION_TYPES.map((type) => (
                <option key={type.value} value={type.value}>
                  {type.label}
                </option>
              ))}
            </NativeSelect>
          </div>
          <TemplateField
            id={`${step.id}-question-${index}`}
            label="Question"
            value={question.question}
            options={variables}
            placeholder={question.type === "score" ? "How actively is the company hiring?" : question.type === "choice" ? "How is the company funded?" : "Is {{contact.name}} still at {{company.name}}?"}
            onChange={(value) => change(index, { question: value })}
          />
          {(question.type === "choice" || question.type === "score") && (
            <Textarea
              aria-label={question.type === "score" ? "Levels, lowest first, one per line" : "Options, one per line"}
              placeholder={question.type === "score" ? "Levels, lowest first, one per line" : "Options, one per line"}
              rows={4}
              value={(question.options ?? []).join("\n")}
              onChange={(event) => change(index, { options: event.target.value.split("\n") })}
            />
          )}
          <p className="caption-style text-subtle">{questionHint(question)}</p>
          {questions.length > 1 && (
            <Button variant="ghost" size="sm" className="self-start" aria-label={`Remove question ${question.key || index + 1}`} onClick={() => remove(index)}>
              Remove
            </Button>
          )}
        </div>
      ))}
      {questions.length < 20 && (
        <Button variant="ghost" size="sm" className="self-start" onClick={add}>
          Add question
        </Button>
      )}
    </fieldset>
  );
}

export default function StepConfig({
  step,
  update,
  variables,
  options,
  feedsParallel = false,
}: {
  step: Step;
  update: (config: Record<string, unknown>) => void;
  variables: VariableOption[];
  options: BuilderOptions;
  feedsParallel?: boolean;
}) {
  const c = step.config;
  const field = (key: string, label: string, extra: { rows?: number; placeholder?: string; hint?: string } = {}) => (
    <TemplateField
      id={`${step.id}-${key}`}
      label={label}
      value={str(c[key])}
      options={variables}
      onChange={(value) => update({ ...c, [key]: value })}
      {...extra}
    />
  );

  switch (step.type) {
    case "ai":
      return (
        <div className="flex flex-col gap-3">
          <Select id={`${step.id}-model`} label="Model" value={aiModelId(str(c.model)) || AI_MODELS[0].id} onChange={(value) => update({ ...c, model: value })} className="sm:w-72">
            {AI_MODELS.map((model) => (
              <option key={model.id} value={model.id}>
                {model.label}
              </option>
            ))}
          </Select>
          {field("prompt", "Prompt", { rows: 8, placeholder: "Review this call with {{company.name}} and…" })}
          <div className="flex flex-col gap-2">
            <label className="caption-style text-subtle flex items-start gap-2">
              <Checkbox className="mt-0.5" checked={c.webSearch === true} onCheckedChange={(value) => update({ ...c, webSearch: value === true })} />
              <span>Search the web</span>
            </label>
            <label className="caption-style text-subtle flex items-start gap-2">
              <Checkbox className="mt-0.5" checked={c.context === true} onCheckedChange={(value) => update({ ...c, context: value === true })} />
              <span>Include everything Orbit knows about the record</span>
            </label>
            <label className="caption-style text-subtle flex items-start gap-2">
              <Checkbox className="mt-0.5" checked={c.linkedin === true} onCheckedChange={(value) => update({ ...c, linkedin: value === true })} />
              <span>Read their LinkedIn profile (needs the contact&apos;s LinkedIn link)</span>
            </label>
          </div>
          <Outputs step={step} update={update} />
        </div>
      );
    case "decide":
      return (
        <div className="flex flex-col gap-3">
          {field("about", "About (optional)", { rows: 2, placeholder: "{{contact.name}}, {{contact.jobTitle}}" })}
          <Questions key={step.id} step={step} update={update} variables={variables} />
          <p className="caption-style text-subtle leading-[1.4]">Sends only the company&apos;s name and website, the questions and About. $0.001 a check.</p>
        </div>
      );
    case "if":
    case "filter":
      return <Conditions step={step} update={update} variables={variables} />;
    case "loop": {
      const parallel = c.parallel === true;
      return (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1">{field("items", "List to go through", { placeholder: "{{steps.ai_1.productRequests}}" })}</div>
            {!parallel && (
              <div className="flex flex-col gap-1.5 sm:w-32">
                <label htmlFor={`${step.id}-limit`} className="caption-style text-subtle">
                  At most
                </label>
                <Input id={`${step.id}-limit`} type="number" min={1} max={LOOP_ITEMS_MAX} value={str(c.limit) || "25"} onChange={(event) => update({ ...c, limit: Number(event.target.value) })} />
              </div>
            )}
          </div>
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={`${step.id}-parallel`} className="ui-style">
              Run items at the same time
            </label>
            <Switch id={`${step.id}-parallel`} className="hit" checked={parallel} label="Run items at the same time" onChange={(on) => update({ ...c, parallel: on, ...(on && c.atOnce === undefined ? { atOnce: AT_ONCE_DEFAULT } : {}) })} />
          </div>
          {parallel && (
            <>
              <div className="flex items-center justify-between gap-3">
                <label htmlFor={`${step.id}-at-once`} className="ui-style">
                  At most
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    id={`${step.id}-at-once`}
                    type="number"
                    min={1}
                    max={AT_ONCE_MAX}
                    className="w-20"
                    value={c.atOnce === undefined ? String(AT_ONCE_DEFAULT) : str(c.atOnce)}
                    onChange={(event) => update({ ...c, atOnce: event.target.value === "" ? "" : Number(event.target.value) })}
                    onBlur={() => update({ ...c, atOnce: loopAtOnce(c) })}
                  />
                  <span className="caption-style text-subtle">at once</span>
                </div>
              </div>
              <p className="caption-style text-subtle">Up to 1,000 items. No Approval step inside.</p>
            </>
          )}
        </div>
      );
    }
    case "delay":
      return (
        <div className="flex gap-2">
          <div className="flex w-28 flex-col gap-1.5">
            <label htmlFor={`${step.id}-amount`} className="caption-style text-subtle">
              Wait
            </label>
            <Input id={`${step.id}-amount`} type="number" min={1} value={str(c.amount) || "1"} onChange={(event) => update({ ...c, amount: Number(event.target.value) })} />
          </div>
          <Select id={`${step.id}-unit`} label="Unit" value={str(c.unit) || "hours"} onChange={(value) => update({ ...c, unit: value })} className="w-36">
            <option value="minutes">Minutes</option>
            <option value="hours">Hours</option>
            <option value="days">Days</option>
          </Select>
        </div>
      );
    case "approval":
      return (
        <div className="flex flex-col gap-3">
          {field("title", "What to approve", { placeholder: "Create Linear issues for {{company.name}}?" })}
          {field("details", "Details to show", { rows: 4 })}
        </div>
      );
    case "create_task":
      return (
        <div className="flex flex-col gap-3">
          {field("title", "Task")}
          {field("notes", "Notes", { rows: 3 })}
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${step.id}-due`} className="caption-style text-subtle">
                Due in (days)
              </label>
              <Input id={`${step.id}-due`} type="number" min={0} value={str(c.dueInDays)} placeholder="No due date" onChange={(event) => update({ ...c, dueInDays: event.target.value })} />
            </div>
            <PersonSelect id={`${step.id}-assignee`} label="Assign to" value={str(c.assignee)} onChange={(value) => update({ ...c, assignee: value })} options={options} />
            <Select id={`${step.id}-link`} label="Link to" value={str(c.link) || "company"} onChange={(value) => update({ ...c, link: value })}>
              {(str(c.link) === "task" || variables.some((variable) => variable.path === "task.title")) && <option value="task">Same as the task</option>}
              <option value="company">The company</option>
              <option value="contact">The contact</option>
              <option value="none">Nothing</option>
            </Select>
          </div>
          {field("dueDate", "Due on (optional)", {
            placeholder: "{{steps.ai_1.followUpOn}}",
            hint: "YYYY-MM-DD. Replaces Due in. Skips weekends, bank holidays and full days.",
          })}
          <label className="caption-style text-subtle flex items-center gap-2">
            <Checkbox checked={c.clickup === true} onCheckedChange={(value) => update({ ...c, clickup: value === true })} />
            Also create it in ClickUp
          </label>
        </div>
      );
    case "add_note":
      return (
        <div className="flex flex-col gap-3">
          <Select id={`${step.id}-target`} label="Add to" value={c.target === "campaign" ? "campaign" : "record"} onChange={(value) => update({ ...c, target: value })}>
            <option value="record">Company or contact</option>
            <option value="campaign">Campaign</option>
          </Select>
          {field("title", "Title")}
          {field("body", "Note", { rows: 5 })}
        </div>
      );
    case "update_record": {
      const object = str(c.object) === "contact" ? "contact" : "company";
      const fields = [...FIELD_OPTIONS[object], { key: "tags", label: "Tags" }];
      return (
        <div className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Select id={`${step.id}-object`} label="Record" value={object} onChange={(value) => update({ ...c, object: value, field: FIELD_OPTIONS[value as "company"][0].key, ...(c.field === "tags" ? { value: "" } : {}) })}>
              <option value="company">Company</option>
              <option value="contact">Contact</option>
            </Select>
            <Select id={`${step.id}-field`} label="Field" value={str(c.field) || fields[0].key} onChange={(value) => update({ ...c, field: value, ...(value === "tags" || c.field === "tags" ? { value: "" } : {}) })}>
              {fields.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.label}
                </option>
              ))}
            </Select>
          </div>
          {(str(c.field) || fields[0].key) === "lifecycle" ? (
            <Select
              id={`${step.id}-value`}
              label="New value"
              value={matchLifecycleOption(options.lifecycles, str(c.value) || "customer")}
              onChange={(value) => update({ ...c, value })}
            >
              {options.lifecycles.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          ) : (str(c.field) || fields[0].key) === "health" ? (
            <Select id={`${step.id}-value`} label="New value" value={str(c.value) || "at_risk"} onChange={(value) => update({ ...c, value })}>
              <option value="healthy">Healthy</option>
              <option value="watch">Watch</option>
              <option value="at_risk">At risk</option>
            </Select>
          ) : str(c.field) === "tags" ? (
            <div className="grid items-end gap-3 sm:grid-cols-[9rem_1fr]">
              <Select id={`${step.id}-tag-action`} label="Change" value={str(c.tagAction) === "remove" ? "remove" : "add"} onChange={(value) => update({ ...c, tagAction: value })}>
                <option value="add">Add</option>
                <option value="remove">Remove</option>
              </Select>
              {field("value", "Tags", { placeholder: "Agency run {{today}}", hint: "Separate tags with commas." })}
            </div>
          ) : (str(c.field) || fields[0].key) === "ownerId" ? (
            <Select id={`${step.id}-value`} label="New owner" value={str(c.value) || "owner"} onChange={(value) => update({ ...c, value })}>
              <option value="owner">Me</option>
              {options.members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </Select>
          ) : (
            field("value", "New value")
          )}
        </div>
      );
    }
    case "board": {
      const boards = [{ id: options.salesPipelineId, name: "Opportunities", stages: options.salesStages }, ...options.boards];
      const board = boards.find((item) => item.id === str(c.boardId));
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Select id={`${step.id}-board`} label="Board" value={str(c.boardId)} onChange={(value) => update({ ...c, boardId: value, stageId: "" })}>
            <option value="">Choose a board</option>
            {boards.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
          <Select id={`${step.id}-stage`} label="Stage" value={str(c.stageId)} onChange={(value) => update({ ...c, stageId: value })}>
            <option value="">First stage (or leave where it is)</option>
            {(board?.stages ?? []).map((stage) => (
              <option key={stage.id} value={stage.id}>
                {stage.name}
              </option>
            ))}
          </Select>
          {board?.id === options.salesPipelineId && <div className="sm:col-span-2">{field("name", "Opportunity name", { placeholder: "{{company.name}}" })}</div>}
        </div>
      );
    }
    case "notify":
      return (
        <div className="flex flex-col gap-3">
          <PersonSelect id={`${step.id}-to`} label="Notify" value={str(c.to)} onChange={(value) => update({ ...c, to: value })} options={options} />
          {field("title", "Title")}
          {field("body", "Message", { rows: 3 })}
        </div>
      );
    case "post_to_chat": {
      const rooms = options.chatRooms ?? [];
      const roomId = str(c.roomId);
      const roomName = str(c.roomName).trim().replace(/^#+/, "").trim();
      const named = roomName ? rooms.filter((room) => room.name.toLowerCase() === roomName.toLowerCase()) : [];
      const selected = roomId || (named.length === 1 ? named[0].id : roomName ? NAMED_ROOM : "");
      const missing = selected === NAMED_ROOM || (Boolean(roomId) && !rooms.some((room) => room.id === roomId));
      return (
        <div className="flex flex-col gap-3">
          <Select
            id={`${step.id}-room`}
            label="Room"
            value={selected}
            onChange={(value) => {
              if (missing && value === selected) return;
              update({ ...c, roomId: value, roomName: rooms.find((room) => room.id === value)?.name ?? "" });
            }}
            className="sm:w-72"
          >
            <option value="">Choose a room</option>
            {missing && <option value={selected}>{!roomName ? "A room you're not in" : !roomId && named.length > 1 ? `#${roomName} (more than one room, pick one)` : `#${roomName} (not one of your rooms)`}</option>}
            {rooms.map((room) => (
              <option key={room.id} value={room.id}>
                #{room.name}
              </option>
            ))}
          </Select>
          {rooms.length === 0 && !missing && <p className="caption-style text-subtle leading-[1.4]">You&apos;re not in any rooms. Create one in Chat.</p>}
          {field("body", "Message", { rows: 4, placeholder: "{{company.name}} just signed." })}
          <p className="caption-style text-subtle leading-[1.4]">Posts as you, marked as sent by this workflow.</p>
        </div>
      );
    }
    case "send_email": {
      const senders = options.senders ?? [];
      const from = str(c.from).trim();
      const primary = senders.find((sender) => sender.primary);
      const chosen = from && primary && from.toLowerCase() === primary.email.toLowerCase() ? "" : from;
      const listed = !chosen || senders.some((sender) => sender.email.toLowerCase() === chosen.toLowerCase());
      const choosable = senders.length > 1 || !listed;
      return (
        <div className="flex flex-col gap-3">
          <p className="caption-style text-subtle">{choosable ? "Sends to the run's contact." : "Sends to the run's contact from your Outlook."}</p>
          {choosable && (
            <Select id={`${step.id}-from`} label="From" value={chosen} onChange={(value) => update({ ...c, from: value })} className="sm:w-72">
              <option value="">{primary ? primary.email : "Main mailbox"}</option>
              {!listed && <option value={chosen}>{chosen} (can&apos;t send)</option>}
              {senders
                .filter((sender) => !sender.primary)
                .map((sender) => (
                  <option key={sender.email} value={sender.email}>
                    {sender.email}
                  </option>
                ))}
            </Select>
          )}
          {field("subject", "Subject")}
          {field("body", "Email", { rows: 6 })}
          <label className="caption-style text-subtle flex items-start gap-2">
            <Checkbox className="mt-0.5" checked={c.automated === true} onCheckedChange={(value) => update({ ...c, automated: value === true })} />
            <span>Add a closing line saying it was sent automatically</span>
          </label>
        </div>
      );
    }
    case "find_records": {
      const object = str(c.object) === "company" ? "company" : "contact";
      const chosen = Array.isArray(c.lifecycles) ? (c.lifecycles as string[]) : [];
      const number = (key: string, label: string, placeholder: string, max: number) => (
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor={`${step.id}-${key}`} className="caption-style text-subtle">
            {label}
          </label>
          <Input
            id={`${step.id}-${key}`}
            type="number"
            min={1}
            max={max}
            placeholder={placeholder}
            value={str(c[key])}
            onChange={(event) => update({ ...c, [key]: event.target.value })}
          />
        </div>
      );
      return (
        <div className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Select id={`${step.id}-object`} label="Find" value={object} onChange={(value) => update({ ...c, object: value })}>
              <option value="contact">Contacts</option>
              <option value="company">Companies</option>
            </Select>
            <Select id={`${step.id}-order`} label="Take first" value={str(c.order) || "least_contacted"} onChange={(value) => update({ ...c, order: value })}>
              <option value="least_contacted">Longest since last contact</option>
              <option value="oldest">Oldest records</option>
              <option value="newest">Newest records</option>
              <option value="name">By name</option>
            </Select>
          </div>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="caption-style text-subtle pb-1">{object === "company" ? "Lifecycle" : "Company lifecycle"} (any if none ticked)</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {options.lifecycles.map((option) => (
                <label key={option.value} className="flex items-center gap-2 text-[13.5px]">
                  <Checkbox
                    checked={chosen.includes(option.value)}
                    onCheckedChange={(value) =>
                      update({ ...c, lifecycles: value === true ? [...chosen, option.value] : chosen.filter((item) => item !== option.value) })
                    }
                  />
                  {option.label}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid gap-3 sm:grid-cols-2">
            <Select id={`${step.id}-deal`} label="Open opportunity" value={str(c.openOpportunity) || "any"} onChange={(value) => update({ ...c, openOpportunity: value })}>
              <option value="any">Either way</option>
              <option value="yes">Has an open opportunity</option>
              <option value="no">No open opportunity</option>
            </Select>
            <Select id={`${step.id}-owner`} label="Owner" value={str(c.owner)} onChange={(value) => update({ ...c, owner: value })}>
              <option value="">Anyone</option>
              <option value="owner">Me</option>
              {options.members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </Select>
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${step.id}-tag`} className="caption-style text-subtle">
                Tag
              </label>
              <Input id={`${step.id}-tag`} value={str(c.tag)} placeholder="Any tag" onChange={(event) => update({ ...c, tag: event.target.value })} />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${step.id}-search`} className="caption-style text-subtle">
                Name, email or title contains
              </label>
              <Input id={`${step.id}-search`} value={str(c.search)} placeholder="Anything" onChange={(event) => update({ ...c, search: event.target.value })} />
            </div>
            {number("quietDays", "Quiet for (days)", "Any", 3650)}
            {number("limit", "At most", "25", feedsParallel ? FIND_LIMIT_PARALLEL : FIND_LIMIT)}
          </div>
          {number("skipDays", "Skip if found in the last (days)", "Never skip", 365)}
          <p className="caption-style text-subtle">Loop over {`{{steps.${step.id}.records}}`} with For each item.</p>
        </div>
      );
    }
    case "upsert_record": {
      const object = str(c.object) === "contact" ? "contact" : "company";
      return (
        <div className="flex flex-col gap-3">
          <Select id={`${step.id}-object`} label="Record" value={object} onChange={(value) => update({ ...c, object: value })} className="sm:w-56">
            <option value="company">Company</option>
            <option value="contact">Contact</option>
          </Select>
          {object === "company" ? (
            <>
              {field("domain", "Domain", { placeholder: "{{steps.ai_1.newDomain}}" })}
              {field("name", "Name", { placeholder: "{{steps.ai_1.newCompany}}" })}
              {field("website", "Website (optional)")}
            </>
          ) : (
            <>
              {field("email", "Email")}
              {field("linkedinUrl", "LinkedIn (optional)", { placeholder: "{{campaign.prospect.linkedinUrl}}" })}
              <div className="grid gap-3 sm:grid-cols-2">
                {field("firstName", "First name")}
                {field("lastName", "Last name")}
              </div>
              {field("jobTitle", "Job title")}
              {field("companyId", "Company id (optional)", { placeholder: "{{steps.upsert_record_1.id}}" })}
            </>
          )}
          {field("tags", "Tags (optional)", { placeholder: "Agency run {{today}}", hint: "Separate tags with commas." })}
          <label className="caption-style text-subtle flex items-center gap-2">
            <Checkbox checked={c.create !== false} onCheckedChange={(value) => update({ ...c, create: value === true })} />
            Create it if it isn&apos;t in Orbit
          </label>
          <label className="caption-style text-subtle flex items-center gap-2">
            <Checkbox checked={c.useInRun === true} onCheckedChange={(value) => update({ ...c, useInRun: value === true })} />
            Use it as the run&apos;s {object} from here
          </label>
        </div>
      );
    }
    case "find_email":
      return <p className="caption-style text-subtle leading-[1.4]">Ends the item when no valid email is found.</p>;
    case "find_campaigns": {
      const channel = c.channel === "email" || c.channel === "linkedin" ? c.channel : "";
      const live = (options.liveCampaigns ?? []).filter((item) => !channel || item.channel === channel);
      const chosen = Array.isArray(c.campaignIds) ? (c.campaignIds as string[]) : [];
      const ended = (options.triggerCampaigns ?? []).filter((item) => chosen.includes(item.id) && !live.some((other) => other.id === item.id));
      const missing = chosen.filter((id) => ![...live, ...ended].some((item) => item.id === id)).map((id) => ({ id, name: "Campaign not found" }));
      return (
        <div className="flex flex-col gap-3">
          <Select id={`${step.id}-channel`} label="Channel" value={channel} onChange={(value) => update({ ...c, channel: value, campaignIds: [] })}>
            <option value="">Email and LinkedIn</option>
            <option value="email">Email</option>
            <option value="linkedin">LinkedIn</option>
          </Select>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="caption-style text-subtle pb-1">Campaigns (all live if none ticked)</legend>
            <div className="flex flex-col gap-2">
              {[...live, ...ended.map((item) => ({ ...item, name: `${item.name || "Untitled campaign"} (not live)` })), ...missing].map((item) => (
                <label key={item.id} className="flex items-center gap-2 text-[13.5px]">
                  <Checkbox
                    checked={chosen.includes(item.id)}
                    onCheckedChange={(value) => update({ ...c, campaignIds: value === true ? [...chosen, item.id] : chosen.filter((id) => id !== item.id) })}
                  />
                  <span className="min-w-0 wrap-anywhere">{item.name || "Untitled campaign"}</span>
                </label>
              ))}
              {live.length + ended.length + missing.length === 0 && <p className="ui-style text-subtle">No live campaigns</p>}
            </div>
          </fieldset>
          <p className="caption-style text-subtle leading-[1.4]">Gives each campaign&apos;s goal, steps, results, replies, settings and notes.</p>
        </div>
      );
    }
    case "add_to_campaign": {
      const campaigns = options.campaigns ?? [];
      const chosen = str(c.campaignId);
      const missing = chosen && !campaigns.some((item) => item.id === chosen);
      const group = (channel: "email" | "linkedin", label: string) => {
        const items = campaigns.filter((item) => item.channel === channel);
        return items.length > 0 ? (
          <optgroup label={label}>
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name || "Untitled campaign"}
              </option>
            ))}
          </optgroup>
        ) : null;
      };
      return (
        <div className="flex flex-col gap-3">
          <Select
            id={`${step.id}-campaign`}
            label="Campaign"
            value={chosen}
            onChange={(value) => {
              const picked = campaigns.find((item) => item.id === value);
              update({ ...c, campaignId: value, campaignName: picked?.name ?? "", channel: picked?.channel ?? "" });
            }}
            className="sm:w-72"
          >
            <option value="">Choose a campaign</option>
            {missing && <option value={chosen}>{str(c.campaignName) || "Campaign not found"}</option>}
            {group("email", "Email")}
            {group("linkedin", "LinkedIn")}
          </Select>
          <p className="caption-style text-subtle leading-[1.4]">Skips customers, open opportunities, people you&apos;ve written to or met, and Do not contact.</p>
        </div>
      );
    }
    case "webhook":
      return (
        <div className="flex flex-col gap-3">
          {field("url", "URL", { placeholder: "https://hooks.slack.com/services/…" })}
          {field("body", "Body (optional)", {
            rows: 6,
            placeholder: '{"text": "{{contact.name}} may have moved to {{steps.ai_1.newCompany}}"}',
            hint: "Empty sends the run's data as JSON.",
          })}
        </div>
      );
    case "create_proposal": {
      const currency = str(c.currency) === "USD" ? "USD" : "GBP";
      const chosen = Array.isArray(c.productIds) ? (c.productIds as string[]) : [];
      const priced = options.products.filter((product) => (currency === "USD" ? product.priceUsd : product.priceGbp) !== null);
      return (
        <div className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-[1fr_9rem]">
            <Select id={`${step.id}-template`} label="Template" value={str(c.templateId)} onChange={(value) => update({ ...c, templateId: value })}>
              <option value="">Choose a template</option>
              {options.proposalTemplates.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name}
                </option>
              ))}
            </Select>
            <Select id={`${step.id}-currency`} label="Currency" value={currency} onChange={(value) => update({ ...c, currency: value })}>
              <option value="GBP">Pounds (£)</option>
              <option value="USD">Dollars ($)</option>
            </Select>
          </div>
          {options.proposalTemplates.length === 0 && (
            <p className="caption-style text-subtle leading-[1.4]">No active templates. Activate one in Proposals.</p>
          )}
          <Select id={`${step.id}-products`} label="Products" value={str(c.products) === "fixed" ? "fixed" : "ai"} onChange={(value) => update({ ...c, products: value })}>
            <option value="ai">AI picks from the call</option>
            <option value="fixed">Always the products I tick</option>
          </Select>
          {str(c.products) === "fixed" ? (
            <fieldset className="flex flex-col gap-1.5">
              <legend className="caption-style text-subtle pb-1.5">Products to add</legend>
              {priced.length === 0 && <p className="caption-style text-subtle">No products have a {currency === "USD" ? "dollar" : "pound"} price yet.</p>}
              {priced.map((product) => (
                <label key={product.id} className="flex items-center gap-2 text-[14px]">
                  <input
                    type="checkbox"
                    checked={chosen.includes(product.id)}
                    onChange={(event) =>
                      update({ ...c, productIds: event.target.checked ? [...chosen, product.id] : chosen.filter((id) => id !== product.id) })
                    }
                  />
                  {product.name}
                </label>
              ))}
            </fieldset>
          ) : (
            field("guidance", "How to choose (optional)", {
              rows: 3,
              placeholder: "Starter for new clients. Ongoing support when they want more.",
            })
          )}
          {field("title", "Title (optional)", { placeholder: "Proposal for {{company.name}}" })}
          <p className="caption-style text-subtle leading-[1.4]">Creates a draft. Nothing is sent.</p>
        </div>
      );
    }
    case "linear_issue":
      return (
        <div className="flex flex-col gap-3">
          {field("title", "Issue title")}
          {field("description", "Description", { rows: 5 })}
          <Select id={`${step.id}-priority`} label="Priority" value={str(c.priority) || "medium"} onChange={(value) => update({ ...c, priority: value })} className="sm:w-48">
            <option value="urgent">Urgent</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </Select>
        </div>
      );
    default:
      return null;
  }
}
