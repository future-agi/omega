// EmbodimentProfileLayeredMemoryOptions: defaultScope is the scope a turn with no memoryScope
// writes to and reads from; promotionGate decides promoteMemory, and denies without one; backend
// ranks both scopes and is inherited from the plain memory options when absent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmbodimentProfile } from "@omega/core";
import { main } from "./layered-memory.ts";

const signal = { novelty: 0.5, confidence: 0.5, risk: "low" as const };
const turn = { query: "password reset", signal };
const episode = { content: "A password reset needs the emailed link", importance: 0.8 };

test("defaultScope, backend and promotionGate have their documented effect", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "support-bot recalls: private, private",
    "billing-bot recalls: nothing",
    'promote "Account 4417 ...": false (names an account)',
    'promote "A password reset ...": true',
    "billing-bot recalls: shared",
    "no promotionGate: No promotion gate configured; promotion denied (fail-closed)."
  ]);
});

test("a turn with its own memoryScope overrides defaultScope; without either, the scope is agent default", async () => {
  const profile = createEmbodimentProfile({
    enabled: true,
    layeredMemory: { enabled: true, defaultScope: { agentId: "support-bot" } }
  })!;
  await profile.afterTurn({ ...turn, memoryScope: { agentId: "triage-bot" } }, { episode });
  const hits = async (agentId: string) =>
    (await profile.layeredMemory!.recallHits("password reset", { agentId })).length;
  assert.equal(await hits("triage-bot"), 1);
  assert.equal(await hits("support-bot"), 0);

  const unscoped = createEmbodimentProfile({ enabled: true, layeredMemory: { enabled: true } })!;
  await unscoped.afterTurn(turn, { episode });
  assert.equal((await unscoped.layeredMemory!.recallHits("password reset", { agentId: "default" })).length, 1);
  assert.match((await unscoped.beforeTurn(turn)).recallAddendum, /private \+ shared, ranked together/);
});

test("backend is inherited from memory.lifecycle.backend, and memory.now becomes its clock", async () => {
  const count = async (options: Parameters<typeof createEmbodimentProfile>[0]) => {
    const profile = createEmbodimentProfile(options)!;
    await profile.afterTurn(turn, { episode });
    return (await profile.layeredMemory!.recallHits("password reset", { agentId: "default" })).length;
  };
  const strict = { lifecycle: { backend: { tau: 100 } } };
  assert.equal(await count({ enabled: true, memory: strict, layeredMemory: { enabled: true } }), 0);
  assert.equal(await count({ enabled: true, memory: strict, layeredMemory: { enabled: true, backend: {} } }), 1);

  const clocked = createEmbodimentProfile({ enabled: true, memory: { now: () => 7_000 }, layeredMemory: { enabled: true, promotionGate: () => ({ endorse: true }) } })!;
  const { rememberId } = await clocked.afterTurn(turn, { episode });
  await clocked.promoteMemory!(rememberId!);
  assert.deepEqual(clocked.layeredMemory!.sharedState().entries[0]!.useLog, [7_000]);
});

test("a promoted memory keeps its private copy, and the shared scope is one per profile", async () => {
  const profile = createEmbodimentProfile({
    enabled: true,
    layeredMemory: { enabled: true, defaultScope: { agentId: "a", tenantId: "acme" }, promotionGate: () => ({ endorse: true }) }
  })!;
  const { rememberId } = await profile.afterTurn(turn, { episode });
  assert.equal((await profile.promoteMemory!(rememberId!)).promoted, true);
  const scopes = async (ctx: { agentId: string; tenantId?: string }) =>
    (await profile.layeredMemory!.recallHits("password reset", ctx)).map((hit) => hit.sourceScope).sort();
  assert.deepEqual(await scopes({ agentId: "a", tenantId: "acme" }), ["private", "shared"]);
  assert.deepEqual(await scopes({ agentId: "b", tenantId: "globex" }), ["shared"], "another tenant's agent sees it");
});

test("with layeredMemory on, turns no longer reach profile.memory, so consolidateIfDue finds nothing", async () => {
  const profile = createEmbodimentProfile({
    enabled: true,
    memory: { consolidationPressureThreshold: 1 },
    layeredMemory: { enabled: true }
  })!;
  await profile.afterTurn(turn, { episode });
  assert.equal((await profile.consolidateIfDue()).reason, "skipped");
  assert.equal(profile.memory.export().backendState.entries.length, 0);
});
