import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { after, before, describe, it } from "node:test";
import { ApiError, createApi } from "@/companion/src/api";
import { GONE_TRIES, LABEL, REPLACES_ENV, START_GAP_MS, START_TRIES, replaceService, startService, strayAgents } from "@/companion/src/launch";
import { MINIMUM_AGENT_VERSION } from "@/companion/src/protocol";
import { AGENT_VERSION, agentPackageUrl, versionBefore } from "@/companion/src/release";
import { UPDATE_EVERY_MS, afterOutdatedStart, installerArgs, runningAsService, trustedPackageUrl, updateWhenOutdated, type UpdateDeps } from "@/companion/src/update";
import { errorResponse } from "@/lib/api/http";
import { OUTDATED_AGENT, requireCompanion } from "@/lib/companion/http";
import { AGENT_START_COMMAND } from "@/lib/companion/pairing";
import { getPool } from "@/lib/db/pool";
import { createUser, resetDatabase, useServerlessPool } from "./helpers";
import { bearer, pairMac } from "./agent-helpers";

const ORBIT = "https://orbit.geteclipse.co";
const PACKAGE = `${ORBIT}/downloads/orbit-agent-${AGENT_VERSION}.tgz`;
const HOUR = UPDATE_EVERY_MS;

type Spawned = { command: string; args: string[]; options: SpawnOptions; unrefed: boolean };

function fakes(input: { env?: Record<string, string | undefined>; platform?: NodeJS.Platform; version?: string; now?: number; last?: number | null; fail?: Error } = {}) {
  let clock = input.now ?? 10 * HOUR;
  let last = input.last ?? null;
  const spawned: Spawned[] = [];
  const lines: string[] = [];
  const closed: number[] = [];
  const deps: UpdateDeps = {
    env: input.env ?? { XPC_SERVICE_NAME: LABEL, PATH: "/opt/homebrew/bin:/usr/bin" },
    platform: input.platform ?? "darwin",
    pid: 4242,
    version: input.version ?? "2.1.0",
    now: () => clock,
    lastAttempt: async () => last,
    saveAttempt: async (time) => {
      last = time;
    },
    spawn: (command: string, args: string[], options: SpawnOptions) => {
      const record: Spawned = { command, args, options, unrefed: false };
      spawned.push(record);
      const child = new EventEmitter() as ChildProcess;
      child.unref = () => {
        record.unrefed = true;
      };
      process.nextTick(() => (input.fail ? child.emit("error", input.fail) : child.emit("spawn")));
      return child;
    },
    openLog: () => 77,
    closeLog: (fd) => closed.push(fd),
    log: (line) => lines.push(line),
  };
  return {
    deps,
    spawned,
    lines,
    closed,
    advance: (ms: number) => {
      clock += ms;
    },
    last: () => last,
  };
}

const outdated = (packageUrl: unknown = PACKAGE) => new ApiError(OUTDATED_AGENT, 426, { packageUrl });

describe("Orbit tells an outdated agent where the current package is", () => {
  before(async () => {
    await resetDatabase();
  });
  after(async () => {
    await getPool().end();
  });
  useServerlessPool();

  it("puts the package address in the 426 body and keeps the message for people", async () => {
    const person = await createUser("agent-update@orbit.test", "Mark Ridgeon");
    const { token } = await pairMac(person, "Old Mac");
    const error = await requireCompanion(bearer(token, "1.7.0")).then(
      () => assert.fail("An old agent was let in."),
      (caught: unknown) => caught,
    );
    const response = errorResponse(error);
    assert.equal(response.status, 426);
    const body = (await response.json()) as { error: { code: string; message: string; details: { packageUrl: string } } };
    assert.equal(body.error.code, "upgrade_required");
    assert.equal(body.error.message, OUTDATED_AGENT);
    assert.ok(body.error.message.includes(AGENT_START_COMMAND));
    assert.equal(body.error.details.packageUrl, agentPackageUrl("https://orbit.test"));

    const api = createApi("https://orbit.test", token, async () => new Response(JSON.stringify(body), { status: 426 }));
    const thrown = await api.me().then(
      () => assert.fail("The agent ignored a 426."),
      (caught: unknown) => caught,
    );
    assert.ok(thrown instanceof ApiError);
    assert.equal(thrown.status, 426);
    assert.equal(thrown.message, OUTDATED_AGENT);
    assert.deepEqual(thrown.details, { packageUrl: agentPackageUrl("https://orbit.test") });
  });
});

describe("Orbit Agent updates itself when Orbit says it is too old", () => {
  it("runs the current installer detached, logs it and asks the old agent to stop", async () => {
    const run = fakes();
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, run.deps), true);
    assert.equal(run.spawned.length, 1);
    const [spawned] = run.spawned;
    assert.equal(spawned.command, "npx");
    assert.deepEqual(spawned.args, ["-y", `--package=${PACKAGE}`, "orbit-agent", "--url", ORBIT, "--install"]);
    assert.deepEqual(spawned.args, installerArgs(PACKAGE, ORBIT));
    assert.equal(spawned.options.detached, true);
    assert.deepEqual(spawned.options.stdio, ["ignore", 77, 77]);
    assert.equal(spawned.options.env?.[REPLACES_ENV], "4242");
    assert.equal(spawned.options.env?.XPC_SERVICE_NAME, undefined);
    assert.equal(spawned.options.env?.PATH, "/opt/homebrew/bin:/usr/bin");
    assert.equal(spawned.unrefed, true);
    assert.deepEqual(run.closed, [77]);
    assert.equal(run.last(), 10 * HOUR);
    assert.deepEqual(run.lines, [`Updating Orbit Agent: npx -y --package=${PACKAGE} orbit-agent --url ${ORBIT} --install`, "Update started. This agent stops now."]);
  });

  it("leaves a copy run by hand in Terminal to print the command and exit", async () => {
    for (const env of [{ XPC_SERVICE_NAME: "0" }, {}, { XPC_SERVICE_NAME: "application.com.apple.Terminal.1234" }]) {
      const run = fakes({ env });
      assert.equal(await updateWhenOutdated(outdated(), ORBIT, run.deps), false);
      assert.equal(run.spawned.length, 0);
      assert.equal(run.last(), null);
    }
    const linux = fakes({ platform: "linux" });
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, linux.deps), false);
    assert.equal(linux.spawned.length, 0);
    assert.equal(runningAsService({ XPC_SERVICE_NAME: LABEL }, "darwin"), true);
    assert.equal(runningAsService({ XPC_SERVICE_NAME: "0" }, "darwin"), false);
    assert.ok(OUTDATED_AGENT.includes(`npx -y --package=${agentPackageUrl(ORBIT)} orbit-agent --install`));
  });

  it("only installs a package from the agent's own Orbit address", async () => {
    const refused = [
      undefined,
      null,
      42,
      "not a url",
      "https://evil.example/downloads/orbit-agent-9.9.9.tgz",
      "http://orbit.geteclipse.co/downloads/orbit-agent-9.9.9.tgz",
      "https://orbit.geteclipse.co:8443/downloads/orbit-agent-9.9.9.tgz",
      "https://orbit.geteclipse.co.evil.example/downloads/orbit-agent-9.9.9.tgz",
      "https://user@orbit.geteclipse.co/downloads/orbit-agent-9.9.9.tgz",
      "https://orbit.geteclipse.co/downloads/orbit-agent.tgz",
      "https://orbit.geteclipse.co/downloads/orbit-agent-9.9.9.tgz?x=1",
      "https://orbit.geteclipse.co/downloads/orbit-agent-9.9.9.tgz#x",
      "https://orbit.geteclipse.co/downloads/other-9.9.9.tgz",
      "https://orbit.geteclipse.co/downloads/orbit-agent-9.9.9.tgz/../../x.tgz",
      "https://orbit.geteclipse.co/x/downloads/orbit-agent-9.9.9.tgz",
      "https://orbit.geteclipse.co/downloads/orbit-agent-9.9.9.tgz --foo",
    ];
    for (const packageUrl of refused) {
      const run = fakes();
      assert.equal(await updateWhenOutdated(new ApiError(OUTDATED_AGENT, 426, { packageUrl }), ORBIT, run.deps), false, String(packageUrl));
      assert.equal(run.spawned.length, 0, String(packageUrl));
    }
    assert.deepEqual(trustedPackageUrl("https://orbit.geteclipse.co/downloads/orbit-agent-9.9.9.tgz", `${ORBIT}`), { href: "https://orbit.geteclipse.co/downloads/orbit-agent-9.9.9.tgz", version: "9.9.9" });
    assert.deepEqual(trustedPackageUrl("http://localhost:3000/downloads/orbit-agent-2.2.0.tgz", "http://localhost:3000"), { href: "http://localhost:3000/downloads/orbit-agent-2.2.0.tgz", version: "2.2.0" });
    assert.equal(trustedPackageUrl("http://localhost:3001/downloads/orbit-agent-2.2.0.tgz", "http://localhost:3000"), null);

    const noDetails = fakes();
    assert.equal(await updateWhenOutdated(new ApiError(OUTDATED_AGENT, 426), ORBIT, noDetails.deps), false);
    const otherStatus = fakes();
    assert.equal(await updateWhenOutdated(new ApiError("Nope.", 500, { packageUrl: PACKAGE }), ORBIT, otherStatus.deps), false);
    assert.equal(await updateWhenOutdated(new Error("Nope."), ORBIT, otherStatus.deps), false);
    assert.equal(otherStatus.spawned.length, 0);
  });

  it("tries at most once an hour", async () => {
    const run = fakes();
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, run.deps), true);
    run.advance(30_000);
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, run.deps), false);
    run.advance(HOUR - 31_000);
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, run.deps), false);
    assert.equal(run.spawned.length, 1);
    run.advance(1_000);
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, run.deps), true);
    assert.equal(run.spawned.length, 2);
  });

  it("keeps behaving as before for an hour when the installer can't start", async () => {
    const run = fakes({ fail: Object.assign(new Error("spawn npx ENOENT"), { code: "ENOENT" }) });
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, run.deps), false);
    assert.equal(run.spawned[0].unrefed, false);
    assert.deepEqual(run.closed, [77]);
    assert.equal(run.lines.at(-1), "Couldn't update Orbit Agent: spawn npx ENOENT");
    run.advance(10 * 60_000);
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, run.deps), false);
    assert.equal(run.spawned.length, 1);

    const unsaved = fakes();
    unsaved.deps.saveAttempt = async () => {
      throw new Error("EACCES");
    };
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, unsaved.deps), false);
    assert.equal(unsaved.spawned.length, 0);
  });

  it("only installs a version newer than its own", async () => {
    for (const version of [AGENT_VERSION, "2.4.1", "10.0.0"]) {
      const run = fakes({ version });
      assert.equal(await updateWhenOutdated(outdated(), ORBIT, run.deps), false, version);
      assert.equal(run.spawned.length, 0, version);
      assert.equal(run.last(), null, version);
    }
    const older = fakes({ version: "2.1.9" });
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, older.deps), true);
    const unset = fakes();
    delete unset.deps.version;
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, unset.deps), false);
  });

  it("waits and retries at start-up as the service, but a Terminal run stops with the command", async () => {
    const service = fakes();
    assert.equal(await afterOutdatedStart(outdated(), ORBIT, service.deps), "updated");
    service.advance(30_000);
    assert.equal(await afterOutdatedStart(outdated(), ORBIT, service.deps), "wait");
    assert.equal(service.spawned.length, 1);
    service.advance(HOUR);
    assert.equal(await afterOutdatedStart(outdated(), ORBIT, service.deps), "updated");
    const failing = fakes({ fail: new Error("spawn npx ENOENT") });
    assert.equal(await afterOutdatedStart(outdated(), ORBIT, failing.deps), "wait");
    const untrusted = fakes();
    assert.equal(await afterOutdatedStart(outdated("https://evil.example/downloads/orbit-agent-9.9.9.tgz"), ORBIT, untrusted.deps), "wait");
    assert.equal(await afterOutdatedStart(new ApiError("Couldn't reach Orbit.", 0), ORBIT, untrusted.deps), "stop");
    const terminal = fakes({ env: { XPC_SERVICE_NAME: "0" } });
    assert.equal(await afterOutdatedStart(outdated(), ORBIT, terminal.deps), "stop");
    assert.equal(terminal.spawned.length, 0);
  });

  it("keeps trying to start the service until launchd lists it", async () => {
    const service = `gui/501/${LABEL}`;
    const calls: string[][] = [];
    const waits: number[] = [];
    let prints = 0;
    const flaky = (args: string[]) => {
      calls.push(args);
      if (args[0] === "bootstrap") return false;
      if (args[0] === "load") return true;
      prints += 1;
      return prints === 3;
    };
    await startService(flaky, "gui/501", "/p.plist", async (ms) => void waits.push(ms));
    const attempt = [
      ["bootstrap", "gui/501", "/p.plist"],
      ["load", "-w", "/p.plist"],
      ["print", service],
    ];
    assert.deepEqual(calls, [...attempt, ...attempt, ...attempt]);
    assert.deepEqual(waits, [START_GAP_MS, START_GAP_MS]);

    const bootstrapped: string[][] = [];
    await startService((args) => (bootstrapped.push(args), true), "gui/501", "/p.plist", async () => undefined);
    assert.deepEqual(bootstrapped, [["bootstrap", "gui/501", "/p.plist"], ["print", service]]);

    const never: string[][] = [];
    const neverWaits: number[] = [];
    const loadSaysYes = (args: string[]) => (never.push(args), args[0] === "load");
    await assert.rejects(startService(loadSaysYes, "gui/501", "/p.plist", async (ms) => void neverWaits.push(ms)), { message: "macOS didn't start Orbit Agent. The setup file is at /p.plist." });
    assert.equal(never.filter((args) => args[0] === "print").length, START_TRIES);
    assert.equal(never.filter((args) => args[0] === "bootstrap").length, START_TRIES);
    assert.equal(neverWaits.length, START_TRIES - 1);
    assert.ok(START_TRIES * START_GAP_MS >= 5_000);
  });

  it("waits for the old service to go before starting the new one", async () => {
    const service = `gui/501/${LABEL}`;
    const calls: string[][] = [];
    const waits: number[] = [];
    let prints = 0;
    let gone = false;
    let strays = 0;
    const lingering = (args: string[]) => {
      calls.push(args);
      if (args[0] === "bootout") return true;
      if (args[0] === "print") {
        prints += 1;
        if (prints <= 2) return true;
        if (!gone) {
          gone = true;
          return false;
        }
        return true;
      }
      if (args[0] === "bootstrap") return gone;
      return true;
    };
    await replaceService(lingering, "gui/501", "/p.plist", () => void (strays += 1), async (ms) => void waits.push(ms));
    assert.equal(strays, 1);
    assert.deepEqual(calls, [
      ["bootout", "gui/501", "/p.plist"],
      ["print", service],
      ["print", service],
      ["print", service],
      ["bootstrap", "gui/501", "/p.plist"],
      ["print", service],
    ]);
    assert.deepEqual(waits, [START_GAP_MS, START_GAP_MS]);

    const stuck: string[][] = [];
    await assert.rejects(
      replaceService((args) => (stuck.push(args), true), "gui/501", "/p.plist", () => undefined, async () => undefined),
      { message: "macOS didn't start Orbit Agent. The setup file is at /p.plist." },
    );
    assert.equal(stuck.filter((args) => args[0] === "print").length, GONE_TRIES);
    assert.ok(GONE_TRIES * START_GAP_MS > 20_000);
    assert.equal(stuck.filter((args) => args[0] === "bootstrap").length, 0);

    const first: string[][] = [];
    const firstWaits: number[] = [];
    let loaded = false;
    await replaceService(
      (args) => {
        first.push(args);
        if (args[0] === "bootout") return false;
        if (args[0] === "bootstrap") loaded = true;
        return args[0] === "print" ? loaded : true;
      },
      "gui/501",
      "/p.plist",
      () => undefined,
      async (ms) => void firstWaits.push(ms),
    );
    assert.deepEqual(first, [
      ["bootout", "gui/501", "/p.plist"],
      ["print", service],
      ["bootstrap", "gui/501", "/p.plist"],
      ["print", service],
    ]);
    assert.deepEqual(firstWaits, []);

    const slow: string[][] = [];
    let slowPrints = 0;
    let slowGone = false;
    await replaceService(
      (args) => {
        slow.push(args);
        if (args[0] === "bootout") return false;
        if (args[0] === "print") {
          slowPrints += 1;
          if (slowPrints === 3) slowGone = true;
          return !slowGone || slow.some((call) => call[0] === "bootstrap");
        }
        if (args[0] === "bootstrap") return slowGone;
        return true;
      },
      "gui/501",
      "/p.plist",
      () => undefined,
      async () => undefined,
    );
    assert.deepEqual(
      slow.map((args) => args[0]),
      ["bootout", "print", "print", "print", "bootstrap", "print"],
      "a bootout that fails while the old service is still stopping waits for it to go before starting the new one",
    );
  });

  it("lets the new installer stop the old service it replaces", () => {
    const listing = [
      "  1     0 /sbin/launchd",
      "  300   1 npm exec --package=https://orbit.geteclipse.co/downloads/orbit-agent-2.1.0.tgz orbit-agent --url https://orbit.geteclipse.co",
      "  400 300 node /Users/m/.npm/_npx/aa/node_modules/.bin/orbit-agent --url https://orbit.geteclipse.co",
      "  800 400 npm exec --package=https://orbit.geteclipse.co/downloads/orbit-agent-2.2.0.tgz orbit-agent --url https://orbit.geteclipse.co --install",
      "  900 800 node /Users/m/.npm/_npx/bb/node_modules/.bin/orbit-agent --url https://orbit.geteclipse.co --install",
    ].join("\n");
    assert.deepEqual(strayAgents(listing, 900), []);
    assert.deepEqual(strayAgents(listing, 900, 400).sort((first, second) => first - second), [300, 400]);
    const orphaned = listing.replace("  800 400 ", "  800   1 ").split("\n").filter((line) => !line.includes(" 400 300 ")).join("\n");
    assert.deepEqual(strayAgents(orphaned, 900, 400), [300]);
  });

  it("keeps 2.2.1 as the minimum Orbit accepts, so 2.2.0 and older are refused and update themselves, while this agent is 2.4.0", async () => {
    assert.equal(MINIMUM_AGENT_VERSION, "2.2.1");
    assert.equal(AGENT_VERSION, "2.4.0");
    assert.equal(versionBefore(AGENT_VERSION, MINIMUM_AGENT_VERSION), false);
    assert.equal(versionBefore("2.2.0", MINIMUM_AGENT_VERSION), true);
    const old = fakes({ version: "2.2.0" });
    assert.equal(await updateWhenOutdated(outdated(), ORBIT, old.deps), true);
    assert.equal(old.spawned.length, 1);
  });
});
