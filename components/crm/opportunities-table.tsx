"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ScrollArea } from "@/components/_ui/scroll-area";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/_ui/table";
import Tag from "@/components/_ui/tag";
import { AiFilterChip } from "@/components/ai-fields/ai-filters";
import { AiCellButton } from "@/components/ai-fields/answer-detail";
import { AddColumnMenu, AiColumnHeader } from "@/components/ai-fields/column-menu";
import AiFieldDialog from "@/components/ai-fields/field-dialog";
import { Monogram } from "@/components/beautifui/record-marks";
import { ADD_CELL_CLASS, AI_CELL_CLASS, gridTemplate, TABLE_CELL_CLASS, TABLE_GRID_CLASS, TABLE_ROW_CLASS } from "@/components/companies/table/table-columns";
import { SortHeader, useListParams } from "@/components/crm/list-controls";
import { statusTag } from "@/components/proposals/status";
import KeyboardList from "@/components/shortcuts/keyboard-list";
import { aiFilterValue, aiParamKey, aiSortValue, type AiFilter } from "@/lib/ai-fields/params";
import type { AiCell, AiField } from "@/lib/ai-fields/types";
import { formatMoney } from "@/lib/companies";
import { dueTone } from "@/lib/crm/board-format";
import { companyHref, dealHref } from "@/lib/crm/hrefs";
import type { Opportunity, OpportunitySort } from "@/lib/crm/types";
import { formatDateLabel } from "@/lib/date-input";
import type { DealProposal } from "@/lib/proposals/documents";
import { KEYBOARD_ROW_CLASS } from "@/lib/shortcuts";
import { defaultOpportunityOrder, type SortOrder } from "@/lib/sorting";
import { cn } from "@/lib/utils";

export type OpportunityTable = {
  fields: AiField[];
  hidden: string[];
  cells: Record<string, Record<string, AiCell>>;
  filters: AiFilter[];
  sort: OpportunitySort | null;
  aiSort: string | null;
  direction: SortOrder | null;
};

const LATER = "justify-start max-sm:order-1";
const CELL = cn(TABLE_CELL_CLASS, LATER);
const FIRST_CELL = cn(TABLE_CELL_CLASS, "justify-start max-sm:order-first");
const AI_CELL = cn(TABLE_CELL_CLASS, AI_CELL_CLASS);
const ADD_CELL = cn(TABLE_CELL_CLASS, ADD_CELL_CLASS);

const AFTER_FIELDS: { key: string; label: string; sort?: OpportunitySort }[] = [
  { key: "company", label: "Company", sort: "company" },
  { key: "value", label: "Value", sort: "value" },
  { key: "close", label: "Close date", sort: "close" },
  { key: "proposal", label: "Proposal" },
  { key: "owner", label: "Owner", sort: "owner" },
];

const STATUS_TONE = { open: "blue", won: "green", lost: "red" } as const;

function Missing({ label, open }: { label: string; open: boolean }) {
  return open ? <span className="text-warning">{label}</span> : <Nothing />;
}

function Nothing() {
  return (
    <span className="text-faint">
      <span aria-hidden>·</span>
      <span className="sr-only">None</span>
    </span>
  );
}

function OpportunityTableRow({
  opportunity,
  proposal,
  fields,
  cells,
  canManage,
  addColumn,
  today,
}: {
  opportunity: Opportunity;
  proposal: DealProposal | undefined;
  fields: AiField[];
  cells: Record<string, AiCell> | undefined;
  canManage: boolean;
  addColumn: boolean;
  today: string;
}) {
  const router = useRouter();
  const href = dealHref(opportunity.id);
  const close = opportunity.expectedCloseDate;
  const overdue = close && opportunity.status === "open" && dueTone(close, today) === "overdue";
  const linkClass = "truncate text-[13px] underline-offset-[3px] rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60";

  return (
    <TableRow
      role="row"
      onClick={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (event.target instanceof Element && event.target.closest("a, button, input")) return;
        if (event.metaKey || event.ctrlKey) window.open(href, "_blank", "noopener");
        else router.push(href);
      }}
      data-list-row=""
      data-row-href={href}
      className={cn(TABLE_ROW_CLASS, KEYBOARD_ROW_CLASS, "group hover:bg-card/60 cursor-pointer")}
    >
      <TableCell role="cell" className={FIRST_CELL}>
        <span className={cn("flex min-w-[200px] items-center gap-2", fields.length > 0 && "max-sm:min-w-[150px]")}>
          <Monogram name={opportunity.companyName || opportunity.name} />
          <Link href={href} className={cn(linkClass, "max-w-[240px] font-medium", fields.length > 0 && "max-sm:max-w-[118px]")}>
            {opportunity.name}
          </Link>
        </span>
      </TableCell>
      <TableCell role="cell" className={CELL}>
        <Tag tone={STATUS_TONE[opportunity.status]} className="text-[13px]">
          {opportunity.stageName ?? "No stage"}
        </Tag>
      </TableCell>
      {fields.map((field) => (
        <TableCell key={field.id} role="cell" className={AI_CELL}>
          <AiCellButton field={field} cell={cells?.[field.id]} recordId={opportunity.id} recordName={opportunity.name} canManage={canManage} canCheck={opportunity.status !== "lost"} />
        </TableCell>
      ))}
      <TableCell role="cell" className={CELL}>
        {opportunity.companyName ? (
          <Link href={companyHref(opportunity.companyId)} className={cn(linkClass, "max-w-[200px]")}>
            {opportunity.companyName}
          </Link>
        ) : (
          <Nothing />
        )}
      </TableCell>
      <TableCell role="cell" className={cn(CELL, "text-[13px] tabular-nums")}>
        {opportunity.value === null ? <Missing label="No value" open={opportunity.status === "open"} /> : formatMoney(opportunity.value, opportunity.currency)}
      </TableCell>
      <TableCell role="cell" className={cn(CELL, "text-[13px]", overdue ? "text-danger" : "text-subtle")}>
        {close ? formatDateLabel(close) : <Missing label="No close date" open={opportunity.status === "open"} />}
        {overdue && <span className="sr-only">, overdue</span>}
      </TableCell>
      <TableCell role="cell" className={CELL}>
        {proposal ? (
          <Link href={proposal.href} title={`Proposal: ${proposal.title}`} className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
            <Tag tone={statusTag(proposal.status).tone} className="text-[13px]">
              {statusTag(proposal.status).label}
            </Tag>
          </Link>
        ) : (
          <Nothing />
        )}
      </TableCell>
      <TableCell role="cell" className={cn(CELL, "text-subtle text-[13px]")}>
        {opportunity.ownerId ? (opportunity.ownerName ?? "Former member") : "Unassigned"}
      </TableCell>
      {addColumn && <TableCell role="cell" aria-hidden className={ADD_CELL} />}
    </TableRow>
  );
}

export default function OpportunitiesTable({
  opportunities,
  proposals,
  table,
  canManage,
  filtered,
  today,
  adder,
}: {
  opportunities: Opportunity[];
  proposals: Record<string, DealProposal>;
  table: OpportunityTable;
  canManage: boolean;
  filtered: boolean;
  today: string;
  adder: ReactNode;
}) {
  const replaceParams = useListParams();
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [filterField, setFilterField] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ open: boolean; field: AiField | null }>({ open: false, field: null });
  const setError = (text: string | null) => setMessage(text ? { text, error: true } : null);
  const fields = table.fields.filter((field) => !table.hidden.includes(field.id));
  const hidden = table.fields.filter((field) => table.hidden.includes(field.id));
  const addColumn = (canManage && fields.length > 0) || hidden.length > 0;
  const addField = () => setDialog({ open: true, field: null });
  const chips = table.fields.filter((field) => field.id === filterField || table.filters.some((filter) => filter.fieldId === field.id));

  const sortable = (label: string, sort: OpportunitySort | undefined) => {
    if (!sort) return label;
    const usual = defaultOpportunityOrder(sort);
    const direction = !table.aiSort && table.sort === sort ? (table.direction ?? usual) : null;
    const next = direction === null ? usual : direction === "asc" ? "desc" : "asc";
    return <SortHeader label={label} direction={direction} onSort={() => replaceParams({ sort, order: next === usual ? null : next })} />;
  };

  return (
    <div className="border-border flex min-h-0 flex-1 flex-col border-t">
      {chips.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 px-4 py-2">
          {chips.map((field) => (
            <AiFilterChip
              key={field.id}
              field={field}
              filter={table.filters.find((filter) => filter.fieldId === field.id)}
              open={filterField === field.id}
              onOpenChange={(open) => setFilterField(open ? field.id : null)}
              onChange={(filter) => replaceParams({ [aiParamKey(field.id)]: filter ? aiFilterValue(filter) : null })}
            />
          ))}
        </div>
      )}
      {message && (
        <p role={message.error ? "alert" : "status"} className={cn("caption-style px-4 py-2", message.error ? "text-danger" : "text-subtle")}>
          {message.text}
        </p>
      )}
      <ScrollArea orientation="both" className="@container min-h-0 flex-1">
        <KeyboardList sequence>
          <Table role="table" className={cn(TABLE_GRID_CLASS, "w-full pb-24")} style={gridTemplate(2 + fields.length + AFTER_FIELDS.length + (addColumn ? 1 : 0))}>
            <TableHeader role="rowgroup" className="contents">
              <TableRow role="row" className={TABLE_ROW_CLASS}>
                <TableHead role="columnheader" className={FIRST_CELL}>
                  {sortable("Opportunity", "name")}
                </TableHead>
                <TableHead role="columnheader" className={CELL}>
                  {sortable("Stage", "stage")}
                </TableHead>
                {fields.map((field) => (
                  <TableHead key={field.id} role="columnheader" className={AI_CELL}>
                    <AiColumnHeader
                      field={field}
                      direction={table.aiSort === field.id ? (table.direction ?? "desc") : null}
                      canManage={canManage}
                      onSort={(order) => replaceParams({ sort: aiSortValue(field.id), order })}
                      onFilter={() => setFilterField(field.id)}
                      onEdit={() => setDialog({ open: true, field })}
                      onAdd={addField}
                      onError={setError}
                      onNotice={(text) => setMessage({ text, error: false })}
                    />
                  </TableHead>
                ))}
                {AFTER_FIELDS.map((column) => (
                  <TableHead key={column.key} role="columnheader" className={CELL}>
                    {sortable(column.label, column.sort)}
                  </TableHead>
                ))}
                {addColumn && (
                  <TableHead role="columnheader" className={ADD_CELL}>
                    <AddColumnMenu canManage={canManage} hidden={hidden} onAdd={addField} onError={setError} />
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody role="rowgroup" className="contents">
              {opportunities.map((opportunity) => (
                <OpportunityTableRow
                  key={opportunity.id}
                  opportunity={opportunity}
                  proposal={proposals[opportunity.id]}
                  fields={fields}
                  cells={table.cells[opportunity.id]}
                  canManage={canManage}
                  addColumn={addColumn}
                  today={today}
                />
              ))}
              {opportunities.length === 0 && (
                <TableRow role="row" className={TABLE_ROW_CLASS}>
                  <td role="cell" className="caption-style text-muted-foreground col-span-full flex h-[120px] items-center justify-center">
                    {filtered || table.filters.length > 0 ? "No matches" : "No opportunities"}
                  </td>
                </TableRow>
              )}
              <TableRow role="row" className={TABLE_ROW_CLASS}>
                <td role="cell" className="col-span-full">
                  <div className="sticky left-0 w-fit max-w-[100cqw] max-md:w-[100cqw]">{adder}</div>
                </td>
              </TableRow>
            </TableBody>
          </Table>
        </KeyboardList>
      </ScrollArea>
      {canManage && (
        <AiFieldDialog
          key={dialog.field?.id ?? "new"}
          from="conversations"
          open={dialog.open}
          onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
          field={dialog.field}
          views={[]}
        />
      )}
    </div>
  );
}
