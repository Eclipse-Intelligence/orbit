"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import CopyButton from "@/components/_ui/copy-button";
import Field from "@/components/_ui/field";
import { Input } from "@/components/_ui/input";
import { Sheet, SheetCloseButton, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/components/_ui/sheet";
import { addMcpServerAction, connectMcpServerAction } from "@/app/(crm)/settings/mcp-servers";
import { SettingsCard } from "@/components/crm/settings-ui";
import type { McpServerView, McpToolView } from "@/lib/mcp/view";
import { toolsLine } from "@/lib/mcp/view";
import { cn } from "@/lib/utils";
import ChevronRightIcon from "@/public/assets/images/_common/chevron-right.svg";

const SHOWN_TOOLS = 4;

export function McpStatus({ tone, children }: { tone: "on" | "off" | "error"; children: string }) {
  return (
    <span className="caption-style text-subtle flex min-w-0 items-center gap-1.5">
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", tone === "on" ? "bg-success" : tone === "error" ? "bg-danger" : "bg-faint")} />
      <span className="min-w-0">{children}</span>
    </span>
  );
}

export function mcpHost(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
}

function ServerRow({ server }: { server: McpServerView }) {
  const broken = server.status === "error";
  return (
    <li className="border-border border-b last:border-b-0">
      <Link
        href={`/settings/connections/mcp/${server.id}`}
        className="hover:bg-surface-hover focus-visible:ring-ring/60 -mx-2 flex items-center gap-3 rounded-lg px-2 py-2.5 outline-none focus-visible:ring-2"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate text-[14px] leading-5 font-medium">{server.name}</span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <McpStatus tone={broken ? "error" : "on"}>
              {broken ? (server.lastError ?? "Couldn't connect.") : `Connected · ${toolsLine(server)}`}
            </McpStatus>
            <span className="caption-style text-faint max-w-full truncate font-mono">{mcpHost(server.url)}</span>
          </span>
        </span>
        <ChevronRightIcon aria-hidden className="text-faint size-4 shrink-0" />
      </Link>
    </li>
  );
}

type Found = { name: string; url: string; token: string; tools: McpToolView[] };

function AddServerForm({ onClose, onPending }: { onClose: () => void; onPending: (pending: boolean) => void }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [ownApp, setOwnApp] = useState<string | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [pending, setPendingState] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function setPending(next: boolean) {
    setPendingState(next);
    onPending(next);
  }

  useEffect(() => {
    const back = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setPendingState(false);
      onPending(false);
    };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, [onPending]);

  async function connect() {
    setPending(true);
    setError(null);
    const result = await connectMcpServerAction({ name, url, ...(ownApp ? { token: "", clientId, clientSecret } : { token }) }).catch(() => ({
      error: "Couldn't connect. Try again.",
    }));
    if ("signIn" in result) {
      window.location.assign(result.signIn);
      return;
    }
    setPending(false);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    if ("ownApp" in result) {
      setOwnApp(result.ownApp.redirectUri);
      return;
    }
    setFound({ name, url, token, tools: result.tools });
  }

  async function save() {
    if (!found) return;
    setPending(true);
    setError(null);
    const result = await addMcpServerAction({ name: found.name, url: found.url, token: found.token }).catch(() => ({ error: "Couldn't save. Try again." }));
    setPending(false);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    onClose();
    router.push(`/settings/connections/mcp/${result.id}`);
  }

  const shown = found ? found.tools.slice(0, SHOWN_TOOLS) : [];
  const more = found ? found.tools.length - shown.length : 0;
  const ready = name.trim() !== "" && url.trim() !== "" && (!ownApp || clientId.trim() !== "");

  return (
    <>
      <SheetHeader>
        <SheetTitle>Add server</SheetTitle>
        <SheetCloseButton className="hit" disabled={pending} />
      </SheetHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (pending) return;
            if (found) void save();
            else if (ready) void connect();
          }}
        >
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4 sm:px-6">
            {found ? (
              <>
                <McpStatus tone="on">{`Connected · found ${found.tools.length} ${found.tools.length === 1 ? "tool" : "tools"}`}</McpStatus>
                <p className="caption-style text-subtle leading-[1.4]">Every tool asks first. Change that for each tool after saving.</p>
                {found.tools.length > 0 && (
                  <ul className="border-border flex flex-col rounded-lg border" aria-label="Tools found">
                    {shown.map((tool) => (
                      <li key={tool.name} className="border-border flex items-center gap-3 border-b px-3 py-2.5 last:border-b-0">
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="ui-style truncate font-medium">{tool.name}</span>
                          {tool.description && <span className="caption-style text-subtle truncate">{tool.description}</span>}
                        </span>
                        {tool.readOnly && <span className="caption-style text-faint shrink-0">Says read only</span>}
                      </li>
                    ))}
                    {more > 0 && (
                      <li className="ui-style text-subtle px-3 py-2.5">{`${more} more`}</li>
                    )}
                  </ul>
                )}
              </>
            ) : (
              <>
                <Field label="Name" htmlFor="mcp-name">
                  <Input id="mcp-name" value={name} maxLength={40} autoComplete="off" onChange={(event) => setName(event.target.value)} />
                </Field>
                <Field label="URL" htmlFor="mcp-url">
                  <Input
                    id="mcp-url"
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="https://"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                  />
                </Field>
                {!ownApp && (
                  <Field label="Token" htmlFor="mcp-token">
                    <Input
                      id="mcp-token"
                      type="password"
                      autoComplete="off"
                      placeholder="Optional. Sent as a bearer token."
                      value={token}
                      onChange={(event) => setToken(event.target.value)}
                    />
                  </Field>
                )}
                {ownApp && (
                  <>
                    <p className="caption-style text-subtle leading-[1.4]">
                      {`${name.trim() || "This server"} needs an app you create. Add this redirect URL to it, then paste its client ID and secret.`}
                    </p>
                    <Field label="Redirect URL" htmlFor="mcp-redirect">
                      <div className="flex items-center gap-2">
                        <Input id="mcp-redirect" readOnly value={ownApp} className="min-w-0 flex-1 font-mono text-[13px]" onFocus={(event) => event.target.select()} />
                        <CopyButton text={ownApp} className="hit h-9 shrink-0" ariaLabel="Copy redirect URL" />
                      </div>
                    </Field>
                    <Field label="Client ID" htmlFor="mcp-client-id">
                      <Input
                        id="mcp-client-id"
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        value={clientId}
                        onChange={(event) => setClientId(event.target.value)}
                      />
                    </Field>
                    <Field label="Client secret" htmlFor="mcp-client-secret">
                      <Input
                        id="mcp-client-secret"
                        type="password"
                        autoComplete="off"
                        placeholder="Optional"
                        value={clientSecret}
                        onChange={(event) => setClientSecret(event.target.value)}
                      />
                    </Field>
                  </>
                )}
              </>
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
            {found ? (
              <Button variant="primary" size="sm" type="submit" className="hit" disabled={pending}>
                {pending ? "Saving…" : "Save"}
              </Button>
            ) : (
              <Button variant="primary" size="sm" type="submit" className="hit" disabled={pending || !ready}>
                {pending ? "Connecting…" : "Connect"}
              </Button>
            )}
          </SheetFooter>
        </form>
    </>
  );
}

function AddServerSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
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
        <AddServerForm
          onClose={() => {
            busy.current = false;
            onOpenChange(false);
          }}
          onPending={(pending) => {
            busy.current = pending;
          }}
        />
      </SheetContent>
    </Sheet>
  );
}

export default function McpServersCard({ servers }: { servers: McpServerView[] }) {
  const [adding, setAdding] = useState(false);
  const addButton = (
    <Button variant="secondary" size="sm" className="hit" onClick={() => setAdding(true)}>
      Add server
    </Button>
  );
  return (
    <>
      <SettingsCard
        title="MCP servers"
        description="The assistant can use these in your chats. Only you can see them."
        action={servers.length > 0 ? addButton : undefined}
      >
        {servers.length > 0 ? (
          <ul className="flex flex-col">
            {servers.map((server) => (
              <ServerRow key={server.id} server={server} />
            ))}
          </ul>
        ) : (
          <>
            <McpStatus tone="off">None added</McpStatus>
            <div>{addButton}</div>
          </>
        )}
      </SettingsCard>
      <AddServerSheet open={adding} onOpenChange={setAdding} />
    </>
  );
}
