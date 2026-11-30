import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { withDeadline } from "./deadline";
import { AGENT_VERSION } from "./release";

export type RequestId = string | number;

export type ServerRequestHandler = (id: RequestId, method: string, params: Record<string, unknown>) => Promise<unknown>;

export type NotificationHandler = (method: string, params: Record<string, unknown>) => void;

export type AppServer = {
  request: <T = Record<string, unknown>>(method: string, params: unknown) => Promise<T>;
  onNotification: (handler: NotificationHandler) => void;
  onRequest: (handler: ServerRequestHandler) => void;
  exited: Promise<string>;
  close: () => void;
};

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export const NO_SUCH_METHOD = -32601;

export const CLIENT_NAME = "codex_cli_rs";

type Wire = { id?: RequestId; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number; message?: string } };

export type Transport = { write: (line: string) => void; lines: AsyncIterable<string>; exited: Promise<string>; kill: () => void };

export function connect(transport: Transport): AppServer {
  let next = 0;
  const pending = new Map<RequestId, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const notified: NotificationHandler[] = [];
  let requested: ServerRequestHandler | null = null;
  let gone: string | null = null;

  const send = (message: Record<string, unknown>) => {
    if (gone === null) transport.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };

  const answer = async (id: RequestId, method: string, params: Record<string, unknown>) => {
    try {
      if (!requested) throw new RpcError(`Orbit Agent can't answer ${method}.`, NO_SUCH_METHOD);
      send({ id, result: (await requested(id, method, params)) ?? {} });
    } catch (error) {
      send({ id, error: { code: error instanceof RpcError ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  };

  void (async () => {
    for await (const line of transport.lines) {
      if (!line.trim()) continue;
      let message: Wire;
      try {
        message = JSON.parse(line) as Wire;
      } catch {
        continue;
      }
      if (message.method && message.id !== undefined) void answer(message.id, message.method, message.params ?? {});
      else if (message.method) for (const handler of notified) handler(message.method, message.params ?? {});
      else if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id)!;
        pending.delete(message.id);
        if (message.error) waiter.reject(new RpcError(message.error.message ?? "Codex refused that request.", message.error.code ?? -32603));
        else waiter.resolve(message.result ?? {});
      }
    }
  })();

  const exited = transport.exited.then((reason) => {
    gone = reason;
    for (const waiter of pending.values()) waiter.reject(new Error(reason));
    pending.clear();
    return reason;
  });

  return {
    request: <T>(method: string, params: unknown) =>
      new Promise<T>((resolve, reject) => {
        if (gone !== null) return reject(new Error(gone));
        const id = ++next;
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
        send({ id, method, params });
      }),
    onNotification: (handler) => {
      notified.push(handler);
    },
    onRequest: (handler) => {
      requested = handler;
    },
    exited,
    close: () => transport.kill(),
  };
}

export const CODEX_MISSING = "Couldn't start Codex. Install it with npm install -g @openai/codex, then sign in with orbit-agent --login codex.";

const TAIL_CHARS = 2_000;

export function withTail(reason: string, stderr: string) {
  const tail = stderr.replace(/\x1b\[[0-9;]*m/g, "").trim().slice(-TAIL_CHARS).trim();
  return tail ? `${reason} ${tail}` : reason;
}

export function spawnTransport(options: { command?: string; args?: string[]; cwd: string; env: Record<string, string | undefined> }): Transport {
  const child = spawn(options.command ?? "codex", options.args ?? ["app-server"], {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const errors: string[] = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    errors.push(chunk);
    if (errors.length > 20) errors.shift();
  });
  child.stdin.on("error", () => undefined);
  const exited = new Promise<string>((resolve) => {
    child.on("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ENOENT" ? CODEX_MISSING : `Couldn't start Codex: ${error.message}`));
    child.on("exit", (code, signal) => resolve(withTail(signal ? "Codex stopped." : `Codex stopped (exit ${code}).`, errors.join(""))));
  });
  return {
    write: (line) => {
      if (child.stdin.writable) child.stdin.write(line);
    },
    lines: createInterface({ input: child.stdout }),
    exited,
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
}

export const START_TIMEOUT_MS = 60_000;
export const NO_ANSWER = "Codex didn't respond.";

export async function startAppServer(transport: Transport, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<AppServer> {
  const server = connect(transport);
  try {
    await withDeadline(
      Promise.race([
        server.request("initialize", {
          clientInfo: { name: CLIENT_NAME, title: "Orbit Agent", version: AGENT_VERSION },
          capabilities: { experimentalApi: false, requestAttestation: false },
        }),
        server.exited.then((reason) => Promise.reject(new Error(reason))),
      ]),
      options.timeoutMs ?? START_TIMEOUT_MS,
      NO_ANSWER,
      options.signal,
    );
  } catch (error) {
    server.close();
    throw error;
  }
  transport.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
  return server;
}
