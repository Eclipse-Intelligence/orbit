"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/_ui/button";
import HoldButton from "@/components/_ui/hold-button";
import { NativeSelect } from "@/components/_ui/native-select";
import Switch from "@/components/_ui/switch";
import { SettingsCard } from "@/components/crm/settings-ui";
import {
  createPairingCodeAction,
  listCompanionsAction,
  removeAgentRuleAction,
  removeTaskRunRuleAction,
  revokeCompanionAction,
  saveAgentYoloAction,
  saveTaskRunModelAction,
} from "@/app/(crm)/settings/ai-accounts";
import { REASONING_LABELS, assistantModel, availableModels, type ModelSource } from "@/lib/assistant/models";
import type { TaskRunRule, TaskRunSettings } from "@/lib/assistant/task-run-settings";
import type { CompanionSummary } from "@/lib/companion/pairing";
import { formatWhen } from "@/lib/companies";
import { cn, GENERIC_ERROR } from "@/lib/utils";
import { agentPackageUrl } from "@/companion/src/release";

const PRODUCTION_URL = "https://orbit.geteclipse.co";
const PAIR_POLL_MS = 3_000;
const STATUS_POLL_MS = 15_000;

function statusKey(companions: CompanionSummary[]) {
  return JSON.stringify(companions.map((companion) => [companion.id, companion.name, companion.online, companion.outdated, companion.accounts, companion.rules, companion.rulesOmitted]));
}

function Status({ on, children }: { on: boolean; children: string }) {
  return (
    <span className="caption-style text-subtle flex items-center gap-1.5">
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", on ? "bg-success" : "bg-faint")} />
      {children}
    </span>
  );
}

function Row({
  id,
  title,
  status,
  on,
  detail,
  action,
  children,
}: {
  id?: string;
  title: string;
  status: string;
  on: boolean;
  detail?: string;
  action: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div id={id} className="flex scroll-mt-4 flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-foreground text-[14px] leading-5 font-medium">{title}</span>
          <Status on={on}>{status}</Status>
          {detail && <span className="caption-style text-subtle">{detail}</span>}
        </div>
        <div className="flex shrink-0 items-center gap-2">{action}</div>
      </div>
      {children}
    </div>
  );
}

function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  return (
    <div className="flex items-start gap-2 rounded-lg bg-black/30 p-2.5">
      <code className="text-soft min-w-0 flex-1 font-mono text-[12.5px] leading-5 break-all">{text}</code>
      <Button variant="secondary" size="sm" onClick={copy}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

function agentCommand(origin: string, code?: string) {
  const base = `npx -y --package=${agentPackageUrl(origin)} orbit-agent`;
  const pair = code ? ` --pair ${code}` : "";
  return `${base}${pair}${origin === PRODUCTION_URL ? "" : ` --url ${origin}`} --install`;
}

const noSubscription = () => () => undefined;

function codexLogin(origin: string) {
  return `npx -y --package=${agentPackageUrl(origin)} orbit-agent --login codex`;
}

function RuleList({ companion }: { companion: CompanionSummary }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function remove(rule: string[]) {
    const key = JSON.stringify(rule);
    setBusy(key);
    setError(null);
    const result = await removeAgentRuleAction(companion.id, rule).catch(() => ({ error: GENERIC_ERROR }));
    setBusy(null);
    if (result.error) setError(result.error);
    else router.refresh();
  }

  if (companion.rules.length === 0 && companion.rulesOmitted === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <span className="caption-style text-subtle leading-[1.4]">Commands Codex always runs on {companion.name}, in every chat and emailed job:</span>
      <ul className="flex flex-col gap-2">
        {companion.rules.map(({ command, removing }) => {
          const key = JSON.stringify(command);
          return (
            <li key={key} className="flex items-center justify-between gap-3 rounded-lg bg-white/[0.03] px-3 py-2">
              <code className="text-soft min-w-0 font-mono text-[12.5px] leading-5 break-all">{command.join(" ")}</code>
              {removing ? (
                <span className="caption-style text-subtle max-w-[45%] text-right">Removing when {companion.name} is next running</span>
              ) : (
                <Button variant="ghost" size="sm" className="hit" disabled={busy !== null} onClick={() => remove(command)} aria-label={`Remove the rule for ${command.join(" ")}`}>
                  Remove
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {companion.rulesOmitted > 0 && <span className="caption-style text-subtle leading-[1.4]">And {companion.rulesOmitted.toLocaleString("en-GB")} more.</span>}
      {error && <p role="alert" className="caption-style text-danger leading-[1.4]">{error}</p>}
    </div>
  );
}

function ChatGptRow({ companions }: { companions: CompanionSummary[] }) {
  const origin = useSyncExternalStore(
    noSubscription,
    () => window.location.origin,
    () => PRODUCTION_URL,
  );
  const signedIn = companions.find((companion) => companion.accounts.codex && companion.online) ?? companions.find((companion) => companion.accounts.codex);
  const apiKey = !signedIn ? companions.find((companion) => companion.accounts.codexApiKey) : undefined;
  const withRules = companions.filter((companion) => companion.rules.length > 0 || companion.rulesOmitted > 0);

  return (
    <Row
      id="chatgpt"
      title="ChatGPT"
      on={Boolean(signedIn?.online)}
      status={
        signedIn
          ? signedIn.online
            ? `Signed in on ${signedIn.name}`
            : `Signed in on ${signedIn.name}, not running`
          : apiKey
            ? `Codex on ${apiKey.name} uses an API key, not ChatGPT`
            : companions.length > 0
              ? "Not signed in on Orbit Agent"
              : "Not connected"
      }
      detail="Through Codex on your Mac"
      action={null}
    >
      {!signedIn && companions.length === 0 && <span className="caption-style text-subtle leading-[1.4]">Pair a Mac above first.</span>}
      {!signedIn && companions.length > 0 && (
        <div className="flex flex-col gap-2">
          <span className="caption-style text-subtle leading-[1.4]">Install Codex on your Mac, then run this in Terminal:</span>
          <CopyLine text={codexLogin(origin)} />
        </div>
      )}
      {withRules.map((companion) => (
        <RuleList key={companion.id} companion={companion} />
      ))}
    </Row>
  );
}

function AgentRow({ companions }: { companions: CompanionSummary[] }) {
  const router = useRouter();
  const [pairing, setPairing] = useState<{ code: string; origin: string; known: string[]; expiresAt: number } | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [origin, setOrigin] = useState(PRODUCTION_URL);
  const shown = useRef(statusKey(companions));
  const online = companions.find((companion) => companion.online);

  useEffect(() => {
    shown.current = statusKey(companions);
  }, [companions]);

  useEffect(() => {
    if (!pairing) return;
    const known = new Set(pairing.known);
    let live = true;
    async function paired() {
      const latest = await listCompanionsAction().catch(() => null);
      if (!live || !latest || !latest.some((companion) => !known.has(companion.id))) return false;
      setPairing(null);
      router.refresh();
      return true;
    }
    const timer = window.setInterval(() => void paired(), PAIR_POLL_MS);
    const expiry = window.setTimeout(
      async () => {
        window.clearInterval(timer);
        if ((await paired()) || !live) return;
        setPairing(null);
        setExpired(true);
      },
      Math.max(0, pairing.expiresAt - Date.now()),
    );
    return () => {
      live = false;
      window.clearInterval(timer);
      window.clearTimeout(expiry);
    };
  }, [pairing, router]);

  useEffect(() => {
    let live = true;
    async function check() {
      if (document.hidden) return;
      const latest = await listCompanionsAction().catch(() => null);
      if (live && latest && statusKey(latest) !== shown.current) router.refresh();
    }
    const timer = window.setInterval(() => void check(), STATUS_POLL_MS);
    const onVisible = () => {
      if (!document.hidden) void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router]);

  async function start() {
    setBusy(true);
    setError(null);
    setExpired(false);
    const known = await listCompanionsAction().catch(() => companions);
    const result = await createPairingCodeAction().catch(() => ({ error: GENERIC_ERROR }));
    setBusy(false);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    setOrigin(window.location.origin);
    setPairing({ code: result.code, origin: window.location.origin, known: known.map((companion) => companion.id), expiresAt: Date.parse(result.expiresAt) });
  }

  async function remove(id: string) {
    setBusy(true);
    setError(null);
    const result = await revokeCompanionAction(id).catch(() => ({ error: GENERIC_ERROR }));
    setBusy(false);
    if (result.error) setError(result.error);
    else router.refresh();
  }

  return (
    <Row
      id="orbit-agent"
      title="Claude"
      on={Boolean(online)}
      status={
        online
          ? online.accounts.claude !== false || online.outdated
            ? `Orbit Agent running on ${online.name}`
            : `Orbit Agent running on ${online.name}, Claude not signed in`
          : companions.length > 0
            ? "Orbit Agent paired, not running"
            : "Not connected"
      }
      detail="Through Claude Code on your Mac"
      action={
        pairing ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setPairing(null);
              setExpired(false);
            }}
          >
            Cancel
          </Button>
        ) : (
          <Button variant={companions.length > 0 ? "secondary" : "primary"} size="sm" disabled={busy} onClick={start}>
            Pair a Mac
          </Button>
        )
      }
    >
      {pairing && (
        <ol className="flex flex-col gap-3 rounded-lg bg-white/[0.03] p-3.5">
          <li className="caption-style text-subtle leading-[1.4]">
            1. Make sure Claude Code is installed on your Mac. Orbit Agent asks you to sign in to Claude the first time it runs.
          </li>
          <li className="flex flex-col gap-2">
            <span className="caption-style text-subtle leading-[1.4]">2. In Terminal, run:</span>
            <CopyLine text={agentCommand(pairing.origin, pairing.code)} />
          </li>
          <li className="caption-style text-subtle leading-[1.4]">
            3. The code works for 10 minutes. You can close Terminal once it connects.
          </li>
        </ol>
      )}
      {companions.length > 0 && (
        <ul className="flex flex-col gap-2">
          {companions.map((companion) => (
            <li key={companion.id} className="flex items-center justify-between gap-3 rounded-lg bg-white/[0.03] px-3 py-2">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-foreground truncate text-[13px] leading-5">{companion.name}</span>
                <Status on={companion.online}>
                  {companion.online ? (companion.outdated ? "Running, needs updating" : "Running") : companion.lastSeenAt ? `Last seen ${formatWhen(companion.lastSeenAt)}` : "Not seen yet"}
                </Status>
              </div>
              <HoldButton disabled={busy} onConfirm={() => void remove(companion.id)} className="shrink-0 pointer-coarse:h-11 pointer-coarse:px-4">
                Hold to remove<span className="sr-only"> {companion.name}</span>
              </HoldButton>
            </li>
          ))}
        </ul>
      )}
      {online?.outdated && !pairing && (
        <div className="flex flex-col gap-2">
          <span className="caption-style text-subtle leading-[1.4]">To update it, run this in Terminal on your Mac:</span>
          <CopyLine text={agentCommand(origin)} />
        </div>
      )}
      {companions.length > 0 && !online && !pairing && (
        <div className="flex flex-col gap-2">
          <span className="caption-style text-subtle leading-[1.4]">
            To start it, run this in Terminal on your Mac:
          </span>
          <CopyLine text={agentCommand(origin)} />
        </div>
      )}
      {expired && !pairing && (
        <p role="status" className="caption-style text-subtle leading-[1.4]">
          That code expired.
        </p>
      )}
      {error && (
        <p role="alert" className="caption-style text-danger leading-[1.4]">
          {error}
        </p>
      )}
    </Row>
  );
}

const SOURCE_NAMES: Record<ModelSource, string> = { claude: "Claude", chatgpt: "ChatGPT" };

function TaskRunRules({ rules, busy, onRemove }: { rules: TaskRunRule[]; busy: boolean; onRemove: (rule: TaskRunRule) => void }) {
  if (rules.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <span className="caption-style text-subtle leading-[1.4]">Always allowed in your task runs:</span>
      <ul className="flex flex-col gap-2">
        {rules.map((rule) => (
          <li key={JSON.stringify(rule.rule)} className="flex items-center justify-between gap-3 rounded-lg bg-white/[0.03] px-3 py-2">
            <code className="text-soft min-w-0 font-mono text-[12.5px] leading-5 break-all">{rule.label}</code>
            <Button variant="ghost" size="sm" className="hit" disabled={busy} onClick={() => onRemove(rule)} aria-label={`Remove ${rule.label}`}>
              Remove
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TaskRunsRow({ initial, connected, paired }: { initial: TaskRunSettings; connected: ModelSource[]; paired: boolean }) {
  const [settings, setSettings] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = assistantModel(settings.model);
  const models = availableModels(connected);
  const usable = models.some((model) => model.id === settings.model);
  const options = usable || !chosen ? models : [chosen, ...models];

  async function run(work: () => Promise<{ settings?: TaskRunSettings; error?: string }>, saves: boolean) {
    setBusy(true);
    setError(null);
    setSaved(false);
    const result = await work().catch(() => ({ error: GENERIC_ERROR }) as { settings?: TaskRunSettings; error?: string });
    setBusy(false);
    if (result.error) setError(result.error);
    if (result.settings) {
      setSettings(result.settings);
      if (saves) setSaved(true);
    }
  }

  return (
    <div id="task-runs" className="flex scroll-mt-4 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-foreground text-[14px] leading-5 font-medium">Task runs</span>
        <span className="caption-style text-subtle">Tasks you hand to Orbit Agent</span>
      </div>
      {!paired ? (
        <span className="caption-style text-subtle leading-[1.4]">Pair a Mac above first.</span>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="task-run-model" className="sr-only">
            Model for task runs
          </label>
          <NativeSelect
            id="task-run-model"
            value={settings.model}
            disabled={busy || models.length === 0}
            onChange={(event) => void run(() => saveTaskRunModelAction(event.target.value, settings.reasoning), true)}
            className="w-auto"
          >
            {options.map((model) => (
              <option key={model.id} value={model.id}>
                {model.label}
              </option>
            ))}
          </NativeSelect>
          <label htmlFor="task-run-reasoning" className="sr-only">
            Reasoning for task runs
          </label>
          <NativeSelect
            id="task-run-reasoning"
            value={settings.reasoning}
            disabled={busy || !usable}
            onChange={(event) => void run(() => saveTaskRunModelAction(settings.model, event.target.value), true)}
            className="w-auto"
          >
            {(chosen?.reasoning ?? []).map((level) => (
              <option key={level} value={level}>
                {REASONING_LABELS[level]}
              </option>
            ))}
          </NativeSelect>
          {saved && (
            <span role="status" className="caption-style text-subtle">
              Saved
            </span>
          )}
        </div>
      )}
      {paired && chosen && !usable && (
        <span className="caption-style text-warning leading-[1.4]">
          {chosen.label} needs {SOURCE_NAMES[chosen.source]} signed in on Orbit Agent. Until then, hand-overs are refused.
        </span>
      )}
      <TaskRunRules rules={settings.rules} busy={busy} onRemove={(rule) => void run(() => removeTaskRunRuleAction(rule.rule), false)} />
      {error && (
        <p role="alert" className="caption-style text-danger leading-[1.4]">
          {error}
        </p>
      )}
    </div>
  );
}

function YoloRow({ initial, paired }: { initial: boolean; paired: boolean }) {
  const [on, setOn] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change(next: boolean) {
    setBusy(true);
    setError(null);
    setOn(next);
    const result = await saveAgentYoloAction(next).catch(() => ({ error: GENERIC_ERROR }) as { settings?: TaskRunSettings; error?: string });
    setBusy(false);
    if (result.error) {
      setOn(!next);
      setError(result.error);
    } else if (result.settings) setOn(result.settings.yolo);
  }

  if (!paired) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-foreground text-[14px] leading-5 font-medium">YOLO</span>
          <span className="caption-style text-subtle leading-[1.4]">Commands, file changes and tools on your Mac run without asking, in chats and task runs. Orbit changes and emailed requests still ask.</span>
        </div>
        <Switch className="hit mt-0.5 shrink-0" checked={on} disabled={busy} onChange={(value) => void change(value)} label="YOLO" />
      </div>
      {error && (
        <p role="alert" className="caption-style text-danger leading-[1.4]">
          {error}
        </p>
      )}
    </div>
  );
}

export default function AiAccountsSettings({ companions, taskRuns, connected }: { companions: CompanionSummary[]; taskRuns: TaskRunSettings; connected: ModelSource[] }) {
  return (
    <SettingsCard
      id="ai-accounts"
      title="AI accounts"
      description="Use your own Claude or ChatGPT plan in the assistant."
    >
      <div className="flex flex-col gap-5">
        <AgentRow companions={companions} />
        <ChatGptRow companions={companions} />
        <TaskRunsRow initial={taskRuns} connected={connected} paired={companions.length > 0} />
        <YoloRow initial={taskRuns.yolo} paired={companions.length > 0} />
      </div>
    </SettingsCard>
  );
}
