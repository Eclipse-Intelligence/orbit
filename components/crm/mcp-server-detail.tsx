"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import Field from "@/components/_ui/field";
import HoldButton from "@/components/_ui/hold-button";
import { Input } from "@/components/_ui/input";
import { Sheet, SheetCloseButton, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/components/_ui/sheet";
import {
  allowReadOnlyToolsAction,
  checkMcpServerAction,
  deleteMcpServerAction,
  reconnectMcpServerAction,
  setMcpToolModeAction,
  updateMcpServerAction,
} from "@/app/(crm)/settings/mcp-servers";
import { McpStatus } from "@/components/crm/mcp-servers";
import { formatWhen } from "@/lib/companies";
import type { McpToolMode } from "@/lib/mcp/servers";
import { modeOf, needsSignIn, toolsLine, type McpServerView, type McpToolView } from "@/lib/mcp/view";

const MODES: { value: McpToolMode; label: string }[] = [
  { value: "ask", label: "Ask first" },
  { value: "run", label: "Runs" },
  { value: "off", label: "Off" },
];

function ModeControl({
  serverId,
  tool,
  mode,
  onChange,
}: {
  serverId: string;
  tool: string;
  mode: McpToolMode;
  onChange: (mode: McpToolMode) => void;
}) {
  return (
    <fieldset className="bg-surface-field flex w-fit shrink-0 gap-0.5 rounded-lg p-0.5">
      <legend className="sr-only">{`${tool} mode`}</legend>
      {MODES.map((item) => (
        <label key={item.value} className="relative flex cursor-pointer">
          <input
            type="radio"
            name={`mode-${serverId}-${tool}`}
            value={item.value}
            checked={mode === item.value}
            onChange={() => onChange(item.value)}
            className="peer sr-only"
          />
          <span className="caption-style text-subtle hover:text-foreground peer-checked:bg-surface-active peer-checked:text-foreground peer-focus-visible:ring-ring/60 flex items-center justify-center rounded-md px-2.5 py-1.5 leading-none whitespace-nowrap transition-[background-color,color] duration-150 ease-power3-out peer-focus-visible:ring-2 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11">
            {item.label}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function ToolRow({
  serverId,
  tool,
  mode,
  onChange,
}: {
  serverId: string;
  tool: McpToolView;
  mode: McpToolMode;
  onChange: (mode: McpToolMode) => void;
}) {
  return (
    <li className="border-border flex flex-col gap-2 border-b px-4 py-3 last:border-b-0 sm:grid sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-3 sm:px-5">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="ui-style flex min-w-0 flex-wrap items-baseline gap-x-2 font-medium">
          <span className="min-w-0 break-words">{tool.name}</span>
          {tool.readOnly && <span className="caption-style text-faint font-normal">Says read only</span>}
        </span>
        {tool.description && <span className="caption-style text-subtle line-clamp-2 leading-[1.4]">{tool.description}</span>}
      </div>
      <ModeControl serverId={serverId} tool={tool.name} mode={mode} onChange={onChange} />
    </li>
  );
}

function newHost(saved: string, typed: string) {
  try {
    return new URL(typed.trim()).origin !== new URL(saved).origin;
  } catch {
    return false;
  }
}

function EditForm({
  server,
  onClose,
  onSaved,
  onPending,
}: {
  server: McpServerView;
  onClose: () => void;
  onSaved: (server: McpServerView) => void;
  onPending: (pending: boolean) => void;
}) {
  const [name, setName] = useState(server.name);
  const [url, setUrl] = useState(server.url);
  const [token, setToken] = useState("");
  const [clientId, setClientId] = useState(server.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [pending, setPendingState] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signsIn = server.auth === "oauth";

  function setPending(next: boolean) {
    setPendingState(next);
    onPending(next);
  }

  async function save(clearToken: boolean) {
    setPending(true);
    setError(null);
    const changes: { name?: string; url?: string; token?: string | null; clientId?: string; clientSecret?: string } = {};
    if (name !== server.name) changes.name = name;
    if (url !== server.url) changes.url = url;
    if (signsIn) {
      if (server.ownApp && (server.needsSignIn || clientId.trim() !== (server.clientId ?? ""))) changes.clientId = clientId;
      if (server.ownApp && clientSecret.trim() !== "") changes.clientSecret = clientSecret;
    } else if (clearToken) changes.token = null;
    else if (token.trim() !== "") changes.token = token;
    if (Object.keys(changes).length === 0) {
      setPending(false);
      onClose();
      return;
    }
    const result = await updateMcpServerAction(server.id, changes).catch(() => ({ error: "Couldn't save. Try again." }));
    setPending(false);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    onSaved(result.server);
    onClose();
  }

  return (
    <>
      <SheetHeader>
        <SheetTitle>Edit server</SheetTitle>
        <SheetCloseButton className="hit" disabled={pending} />
      </SheetHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending) void save(false);
          }}
        >
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4 sm:px-6">
            <Field label="Name" htmlFor="mcp-edit-name">
              <Input id="mcp-edit-name" value={name} maxLength={40} autoComplete="off" onChange={(event) => setName(event.target.value)} />
            </Field>
            <Field label="URL" htmlFor="mcp-edit-url">
              <Input
                id="mcp-edit-url"
                type="url"
                inputMode="url"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={url}
                onChange={(event) => setUrl(event.target.value)}
              />
              {!signsIn && server.hasToken && token.trim() === "" && newHost(server.url, url) && (
                <p className="caption-style text-subtle leading-[1.4]">The saved token won&apos;t be sent to a new host. Enter one if it needs it.</p>
              )}
              {signsIn && newHost(server.url, url) && (
                <p className="caption-style text-subtle leading-[1.4]">The sign-in won&apos;t be sent to a new host. Reconnect after saving.</p>
              )}
            </Field>
            {signsIn ? (
              server.ownApp && (
                <>
                  <Field label="Client ID" htmlFor="mcp-edit-client-id">
                    <Input
                      id="mcp-edit-client-id"
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={clientId}
                      onChange={(event) => setClientId(event.target.value)}
                    />
                  </Field>
                  <Field label="Client secret" htmlFor="mcp-edit-client-secret">
                    <Input
                      id="mcp-edit-client-secret"
                      type="password"
                      autoComplete="off"
                      placeholder={server.hasClientSecret ? "Saved. Enter a new one to replace it." : "Optional"}
                      value={clientSecret}
                      onChange={(event) => setClientSecret(event.target.value)}
                    />
                  </Field>
                </>
              )
            ) : (
              <Field label="Token" htmlFor="mcp-edit-token">
                <Input
                  id="mcp-edit-token"
                  type="password"
                  autoComplete="off"
                  placeholder={server.hasToken ? `Saved, ending ${server.tokenHint ?? ""}. Enter a new one to replace it.` : "Optional. Sent as a bearer token."}
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                />
              </Field>
            )}
            {!signsIn && server.hasToken && (
              <div>
                <Button variant="ghost" size="sm" className="hit" disabled={pending} onClick={() => void save(true)}>
                  Remove token
                </Button>
              </div>
            )}
            {error && (
              <p role="alert" className="caption-style text-danger leading-[1.4]">
                {error}
              </p>
            )}
          </div>
          <SheetFooter className="justify-end">
            <Button variant="ghost" size="sm" className="hit" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" type="submit" className="hit" disabled={pending || name.trim() === "" || url.trim() === ""}>
              {pending ? "Saving…" : "Save"}
            </Button>
          </SheetFooter>
        </form>
    </>
  );
}

function EditSheet({
  server,
  open,
  onOpenChange,
  onSaved,
}: {
  server: McpServerView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (server: McpServerView) => void;
}) {
  const busy = useRef(false);
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next && busy.current) return;
        onOpenChange(next);
      }}
    >
      <SheetContent side="right" className="sm:max-w-[28em]" aria-describedby={undefined}>
        <EditForm
          server={server}
          onClose={() => {
            busy.current = false;
            onOpenChange(false);
          }}
          onSaved={onSaved}
          onPending={(pending) => {
            busy.current = pending;
          }}
        />
      </SheetContent>
    </Sheet>
  );
}

export default function McpServerDetail({ initial }: { initial: McpServerView }) {
  const router = useRouter();
  const [server, setServer] = useState(initial);
  const [editing, setEditing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [toolError, setToolError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const broken = server.status === "error";
  const expired = needsSignIn(server);

  useEffect(() => {
    const back = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setChecking(false);
      setReconnecting(false);
    };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, []);
  const waiting = server.tools.filter((tool) => tool.readOnly && modeOf(server, tool.name) === "ask").length;

  function show(next: McpServerView) {
    setServer(next);
  }

  async function check() {
    setChecking(true);
    setError(null);
    const result = await checkMcpServerAction(server.id).catch(() => ({ error: "Couldn't connect. Try again." }));
    setChecking(false);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    show(result.server);
  }

  async function reconnect() {
    setReconnecting(true);
    setError(null);
    const result = await reconnectMcpServerAction(server.id).catch(() => ({ error: "Couldn't sign in. Try again." }));
    if ("error" in result) {
      setReconnecting(false);
      setError(result.error);
      return;
    }
    window.location.assign(result.signIn);
  }

  async function setMode(tool: string, mode: McpToolMode) {
    const before = modeOf(server, tool);
    if (before === mode) return;
    setToolError(null);
    const apply = (value: McpToolMode) =>
      setServer((current) => {
        const kept = Object.entries(current.modes).filter(([name]) => name !== tool);
        const modes = Object.fromEntries(value === "ask" ? kept : [...kept, [tool, value]]) as McpServerView["modes"];
        return { ...current, modes };
      });
    apply(mode);
    const result = await setMcpToolModeAction(server.id, tool, mode).catch(() => ({ error: "Couldn't save. Try again." }));
    if (result.error) {
      apply(before);
      setToolError(result.error);
    }
  }

  async function allowReadOnly() {
    setBulk(true);
    setToolError(null);
    const result = await allowReadOnlyToolsAction(server.id).catch(() => ({ error: "Couldn't save. Try again." }));
    setBulk(false);
    if ("error" in result) {
      setToolError(result.error);
      return;
    }
    setServer(result.server);
  }

  async function remove() {
    setDeleting(true);
    setError(null);
    const result = await deleteMcpServerAction(server.id).catch(() => ({ error: "Couldn't delete. Try again." }));
    if (result.error) {
      setDeleting(false);
      setError(result.error);
      return;
    }
    router.push("/settings/connections");
    router.refresh();
  }

  return (
    <div className="mx-auto flex w-full max-w-[47.5em] flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-2">
          <Link
            href="/settings/connections"
            className="caption-style text-subtle hover:text-foreground focus-visible:ring-ring/60 hit w-fit rounded outline-none focus-visible:ring-2"
          >
            Connections ›
          </Link>
          <h2 className="min-w-0 leading-6 break-words">{server.name}</h2>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" className="hit" onClick={() => setEditing(true)}>
            Edit
          </Button>
          <HoldButton onConfirm={() => void remove()} disabled={deleting}>
            Hold to delete
          </HoldButton>
        </div>
      </div>

      <section aria-label="Status" className="border-sidebar-border bg-sidebar-accent flex flex-wrap items-start justify-between gap-3 rounded-xl border px-4 py-4 sm:px-5">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <McpStatus tone={broken ? "error" : "on"}>
            {broken
              ? (server.lastError ?? "Couldn't connect.")
              : `Connected · ${toolsLine(server)}${server.checkedAt ? ` · checked ${formatWhen(server.checkedAt)}` : ""}`}
          </McpStatus>
          {broken && server.checkedAt && <span className="caption-style text-subtle">{`Checked ${formatWhen(server.checkedAt)}`}</span>}
          <span className="caption-style text-faint font-mono break-all">
            {server.url}
            {server.auth === "oauth" ? " · signed in" : server.hasToken ? ` · token ending ${server.tokenHint ?? ""}` : ""}
          </span>
          {error && (
            <p role="alert" className="caption-style text-danger leading-[1.4]">
              {error}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!expired && (
            <Button variant="secondary" size="sm" className="hit" disabled={checking || reconnecting} onClick={() => void check()}>
              {checking ? "Checking…" : "Check again"}
            </Button>
          )}
          {(expired || (server.auth === "oauth" && broken)) && (
            <Button variant="secondary" size="sm" className="hit" disabled={checking || reconnecting} onClick={() => void reconnect()}>
              {reconnecting ? "Reconnecting…" : "Reconnect"}
            </Button>
          )}
        </div>
      </section>

      <section aria-labelledby="mcp-tools-heading" className="border-sidebar-border bg-sidebar-accent rounded-xl border">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-5">
          <h3 id="mcp-tools-heading" className="leading-5 font-medium">
            Tools
          </h3>
          {server.tools.length > 0 && (
            <Button variant="secondary" size="sm" className="hit" disabled={bulk || waiting === 0} onClick={() => void allowReadOnly()}>
              Let read only tools run
            </Button>
          )}
        </div>
        {toolError && (
          <p role="alert" className="caption-style text-danger border-border border-t px-4 py-3 leading-[1.4] sm:px-5">
            {toolError}
          </p>
        )}
        {server.tools.length === 0 ? (
          <p className="caption-style text-subtle border-border border-t px-4 py-3 sm:px-5">No tools.</p>
        ) : (
          <ul className="border-border flex flex-col border-t">
            {server.tools.map((tool) => (
              <ToolRow key={tool.name} serverId={server.id} tool={tool} mode={modeOf(server, tool.name)} onChange={(mode) => void setMode(tool.name, mode)} />
            ))}
          </ul>
        )}
      </section>
      <p className="caption-style text-subtle leading-[1.4]">New tools the server adds later start as Ask first.</p>

      <EditSheet server={server} open={editing} onOpenChange={setEditing} onSaved={show} />
    </div>
  );
}
