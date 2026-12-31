import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAC_NOT_RUNNING, MAC_NOT_RUNNING_RESUMES, UPDATE_FOR_TASKS, agentLine } from "@/lib/assistant/task-run-labels";

type Run = NonNullable<Parameters<typeof agentLine>[1]>;

function run(state: Run["state"], extra: Partial<Run> = {}): Run {
  return { state, agentOutdated: false, macRunning: true, resumes: false, step: null, reason: null, offerId: null, cards: [], output: null, ...extra };
}

describe("Orbit Agent's line above the comment box", () => {
  it("says what a run is doing now, with its step", () => {
    assert.deepEqual(agentLine("queued", run("queued")), { state: "queued", waits: false, note: null });
    assert.deepEqual(agentLine("working", run("working")), { state: "working", waits: false, note: null });
    assert.deepEqual(agentLine("working", run("working", { step: "Reading Acme", cards: ["approved and running"] })), { state: "working", waits: false, note: "Reading Acme…" });
  });

  it("says why a queued run hasn't started", () => {
    assert.equal(agentLine("queued", run("queued", { macRunning: false }))?.note, MAC_NOT_RUNNING);
    assert.equal(agentLine("queued", run("queued", { macRunning: false, resumes: true }))?.note, MAC_NOT_RUNNING_RESUMES);
    assert.equal(agentLine("queued", run("queued", { macRunning: false, agentOutdated: true }))?.note, UPDATE_FOR_TASKS);
  });

  it("points to whatever is waiting for the person further up", () => {
    assert.deepEqual(agentLine("needs_you", run("needs_you", { cards: ["approval"] })), { state: "needs_you", waits: true, note: null });
    assert.deepEqual(agentLine("looks_done", run("looks_done", { offerId: "offer" })), { state: "looks_done", waits: true, note: null });
    assert.deepEqual(agentLine(null, run("done", { output: "summary" })), { state: "done", waits: true, note: null });
    assert.deepEqual(agentLine("stopped", run("stopped", { output: "half a summary" })), { state: "stopped", waits: true, note: null });
  });

  it("gives the reason a run ended early", () => {
    assert.deepEqual(agentLine("failed", run("failed", { reason: "Sign in to Claude again." })), { state: "failed", waits: false, note: "Sign in to Claude again." });
    assert.equal(agentLine("offline", run("offline", { reason: "Your Mac went offline." }))?.note, "Your Mac went offline.");
  });

  it("shows nothing when the agent has nothing on, was stopped, or finished with nothing to read", () => {
    assert.equal(agentLine(null, null), null);
    assert.equal(agentLine(null, run("done")), null);
    assert.equal(agentLine("stopped", run("stopped")), null);
  });

  it("shows a colleague the state alone", () => {
    assert.deepEqual(agentLine("working", null), { state: "working", waits: false, note: null });
    assert.deepEqual(agentLine("needs_you", null), { state: "needs_you", waits: false, note: null });
  });
});
