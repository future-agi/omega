// BrainMemoryOptions: each ranking setting reorders what a turn recalls, tau drops weak hits, the
// similarity port decides relevance, surpriseImportance scores novelty, and strengthFloor decides
// how many decay sweeps a memory survives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmbodimentProfile, embeddingSimilarityPort } from "@omega/core";
import { main, recalled, seeded } from "./brain-memory.ts";

test("each option changes what the profile recalls or keeps", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'defaults           "refund api timed out", "refund api returned ok", "invoice pdf was blank"',
    'tau 0.3            "refund api timed out", "refund api returned ok"',
    'weights.wBase 10   "refund api returned ok", "refund api timed out", "invoice pdf was blank"',
    'decayExponent 0.2  "refund api returned ok", "refund api timed out", "invoice pdf was blank"',
    'similarity         "money back": lexical nothing; embedding "refund api timed out", "refund api returned ok"',
    "surpriseImportance stored importance 1.0, 0.2, 1.0",
    "strengthFloor      0.05: forgotten after 4 sweeps; 0.2: forgotten after 2 sweeps"
  ]);
});

test("the other weights: wRel 0 ignores the query, wImp 3 puts the important memory back on top", async () => {
  const first = async (backend: Parameters<typeof seeded>[0], query: string) =>
    (await recalled(await seeded(backend), query)).split(", ")[0];
  assert.equal(await first({}, "invoice"), '"invoice pdf was blank"');
  assert.equal(await first({ weights: { wRel: 0 } }, "invoice"), '"refund api timed out"');
  assert.equal(await first({ decayExponent: 0.2 }, "refund api"), '"refund api returned ok"');
  assert.equal(await first({ decayExponent: 0.2, weights: { wImp: 3 } }, "refund api"), '"refund api timed out"');
});

test("an asynchronous embedder is refused", () => {
  const port = embeddingSimilarityPort({ embed: async () => [1] });
  assert.throws(() => port.similarity("a", "b"), /requires a synchronous embedder/);
});

test("defaultTier sets the tier of a memory stored without a kind; the plain loop marks episodes episodic", async () => {
  const signal = { novelty: 0.5, confidence: 0.5, risk: "low" as const };
  const plain = createEmbodimentProfile({ enabled: true, memory: { lifecycle: { backend: { defaultTier: "semantic" } } } })!;
  await plain.afterTurn({ query: "", signal }, { episode: { content: "refund api timed out" } });
  assert.equal(plain.memory.export().backendState.entries[0]!.tier, "episodic");

  const layered = createEmbodimentProfile({
    enabled: true,
    layeredMemory: { enabled: true, backend: { defaultTier: "semantic" }, promotionGate: () => ({ endorse: true }) }
  })!;
  const { rememberId } = await layered.afterTurn({ query: "", signal }, { episode: { content: "refund api timed out" } });
  await layered.promoteMemory!(rememberId!);
  assert.equal(layered.layeredMemory!.sharedState().entries[0]!.tier, "semantic");
});

test("surpriseImportance leaves an explicit importance alone", async () => {
  const signal = { novelty: 0.5, confidence: 0.5, risk: "low" as const };
  const profile = createEmbodimentProfile({ enabled: true, memory: { lifecycle: { backend: { surpriseImportance: true } } } })!;
  await profile.afterTurn({ query: "", signal }, { episode: { content: "refund api timed out", importance: 0.4 } });
  assert.equal(profile.memory.export().backendState.entries[0]!.record.importance, 0.4);
});

test("wSpread scales the association term that a tag matching the query adds", async () => {
  const spreading = async (weights: { wSpread?: number }) => {
    const profile = createEmbodimentProfile({ enabled: true, memory: { lifecycle: { backend: { weights } } } })!;
    await profile.afterTurn({ query: "", signal: { novelty: 0.5, confidence: 0.5, risk: "low" } }, { episode: { content: "api timed out", tags: ["refund"] } });
    const [hit] = await profile.memory.rawLifecycle.store.retrieve("refund", 5);
    return hit!.breakdown?.spreading ?? 0;
  };
  const base = await spreading({});
  assert.ok(base > 0, "a tag that matches a query word adds association");
  assert.equal(await spreading({ wSpread: 0 }), 0);
  assert.equal(await spreading({ wSpread: 2 }), Math.round(base * 2 * 1e6) / 1e6);
});
