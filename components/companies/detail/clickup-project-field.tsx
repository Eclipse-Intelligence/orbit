"use client";

import { useEffect, useId, useRef, useState } from "react";
import { linkCompanyProjectAction, projectFoldersAction } from "@/app/(crm)/clickup-projects";
import { selectClass } from "@/components/_ui/field-styles";
import type { ClickUpFolder } from "@/lib/clickup";
import type { Company } from "@/lib/crm/types";
import ExternalIcon from "@/public/assets/images/booking/external.svg";
import { cn } from "@/lib/utils";

function bySpace(folders: ClickUpFolder[]) {
  const groups = new Map<string, ClickUpFolder[]>();
  for (const folder of folders) groups.set(folder.spaceName, [...(groups.get(folder.spaceName) ?? []), folder]);
  return [...groups.entries()];
}

export default function ClickUpProjectField({ company, url, onSaved }: { company: Company; url: string | null; onSaved: (company: Company) => void }) {
  const id = useId();
  const select = useRef<HTMLSelectElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [folders, setFolders] = useState<ClickUpFolder[] | null>(null);
  const [busy, setBusy] = useState<"loading" | "saving" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const linked = company.clickupFolderId ?? "";
  const missing = folders !== null && linked !== "" && !folders.some((folder) => folder.id === linked);

  useEffect(() => {
    if (folders) select.current?.focus();
  }, [folders]);

  function close() {
    setFolders(null);
    requestAnimationFrame(() => trigger.current?.focus());
  }

  async function open() {
    if (busy) return;
    setError(null);
    setBusy("loading");
    const result = await projectFoldersAction().catch(() => ({ error: "Couldn't load ClickUp folders. Try again." }));
    setBusy(null);
    if ("error" in result) setError(result.error);
    else if (result.folders.length === 0 && !linked) setError("No folders in ClickUp.");
    else setFolders(result.folders);
  }

  async function choose(folderId: string) {
    close();
    if (folderId === linked) return;
    setBusy("saving");
    const result = await linkCompanyProjectAction(company.id, folderId || null).catch(() => ({ error: "Couldn't save. Try again." }));
    setBusy(null);
    if ("error" in result) setError(result.error);
    else onSaved(result.company);
  }

  return (
    <>
      <dt className="caption-style text-subtle flex min-h-8 items-center">
        <label htmlFor={id}>ClickUp</label>
      </dt>
      <dd className="min-w-0">
        {folders ? (
          <select
            ref={select}
            id={id}
            aria-label="ClickUp project"
            defaultValue={linked}
            onChange={(event) => void choose(event.target.value)}
            onBlur={() => setFolders(null)}
            onKeyDown={(event) => {
              if (event.key === "Escape") close();
            }}
            className={cn(selectClass, "h-8")}
          >
            <option value="">None</option>
            {missing && <option value={linked}>{company.clickupFolderName}</option>}
            {bySpace(folders).map(([space, items]) => (
              <optgroup key={space} label={space}>
                {items.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        ) : (
          <span className="flex min-w-0 items-center gap-1">
            <button
              ref={trigger}
              id={id}
              type="button"
              aria-busy={busy !== null}
              aria-label={`ClickUp project: ${company.clickupFolderName ?? "not set"}. Edit`}
              onClick={() => void open()}
              className={cn(
                "hover:bg-white/5 focus-visible:ring-ring/60 -mx-2 flex min-h-8 min-w-0 flex-1 cursor-pointer items-center rounded-md px-2 text-left text-[14px] leading-5 outline-none transition-colors duration-150 focus-visible:ring-2",
                busy && "opacity-70",
              )}
            >
              {busy ? (
                <span className="text-subtle">{busy === "loading" ? "Loading…" : "Saving…"}</span>
              ) : company.clickupFolderName ? (
                <span className="min-w-0 break-words">{company.clickupFolderName}</span>
              ) : (
                <span className="text-subtle">Add</span>
              )}
            </button>
            {url && (
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                aria-label="Open in ClickUp"
                title="Open in ClickUp"
                className="text-subtle hover:text-foreground focus-visible:ring-ring/60 inline-flex size-7 shrink-0 items-center justify-center rounded-full outline-none transition-colors duration-150 hover:bg-white/6 focus-visible:ring-2"
              >
                <ExternalIcon aria-hidden className="size-3.5" />
              </a>
            )}
          </span>
        )}
        <span role="status" className="sr-only">
          {busy === "loading" ? "Loading ClickUp folders" : busy === "saving" ? "Saving" : ""}
        </span>
        {error && (
          <p role="alert" className="caption-style text-danger mt-1">
            {error}
          </p>
        )}
      </dd>
    </>
  );
}
