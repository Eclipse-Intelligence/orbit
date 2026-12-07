import assert from "node:assert/strict";
import { it } from "node:test";
import { keptAlive } from "@/lib/kept-alive";

const later = (ms: number, status: number, body: unknown) => new Promise<{ status: number; body: unknown }>((resolve) => setTimeout(() => resolve({ status, body }), ms));

it("answers a quick result with its own status", async () => {
  const response = await keptAlive(later(1, 429, { error: "Too many requests." }), 200);
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "Too many requests." });
});

it("keeps a slow request open with blanks that still parse as JSON", async () => {
  const response = await keptAlive(later(120, 200, { preparation: { kind: "brief" } }), 20);
  const text = await response.text();
  assert.match(text, /^ {2,}\{/);
  assert.deepEqual(JSON.parse(text), { preparation: { kind: "brief" } });
});
