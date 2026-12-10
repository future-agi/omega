// "How it behaves under failure" on the evolution page: each row, run against the real functions.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BayesianSourcePopulation,
  OmegaRemoteCapabilityRegistry,
  OmegaRemoteLedger,
  OmegaRemoteModelPool,
  createConsciousnessSchema,
  createInMemoryElitePool,
  createLineageDag,
  createQualityGatedEvaluator,
  recombineLineages,
  recursivelySelfImprove,
  runDistributedRsi,
  selectRobustWinner,
  type BayesianSampler,
  type ImproveOwnSourceInput
} from "@omega/core";

function input(evaluate: (src: string) => Promise<{ passes: boolean; fitness: number }>): ImproveOwnSourceInput {
  let source = "1";
  return {
    artifact: { readSource: () => source, writeSource: (next) => { source = next; } },
    goal: "g",
    codegen: { improve: async (cur) => ({ source: String(Number(cur) + 1) }) },
    evaluator: { evaluate },
    consciousness: { memory: [], learnings: [], identity: {}, generation: 0 }
  };
}

test("a NaN fitness throws; bad counts throw before any attempt", async () => {
  await assert.rejects(recursivelySelfImprove(input(async () => ({ passes: true, fitness: Number.NaN })),
    { maxGenerations: 1, budget: 1 }), /current source fitness must be a comparable number/);
  let evaluated = 0;
  const counting = input(async () => { evaluated += 1; return { passes: true, fitness: 0 }; });
  await assert.rejects(recursivelySelfImprove(counting, { maxGenerations: -1, budget: 1 }),
    /maxGenerations must be a non-negative integer/);
  await assert.rejects(recursivelySelfImprove(counting, { maxGenerations: 1, budget: 1.5 }),
    /budget must be a non-negative integer/);
  assert.equal(evaluated, 0);
});

test("the quality gate scores loader, spec and probe failures instead of throwing", async () => {
  const gate = createQualityGatedEvaluator({
    loader: { load: (src) => { if (src === "bad") throw new Error("parse"); return () => "x"; } },
    spec: { run: () => { throw new Error("spec crashed"); } },
    fuzz: { generate: () => [{ id: "p", invoke: () => { throw new Error("boom"); } }] }
  });
  assert.deepEqual(await gate.evaluate("bad"), { passes: false, fitness: 0 });
  const spec = await gate.evaluateDetailed("good");
  assert.equal(spec.correctness, 0);
  assert.deepEqual(spec.failedProbes, ["p"]);
});

test("an island evaluation that throws rejects the distributed run", async () => {
  const evaluator = { evaluate: async () => { throw new Error("grader down"); } };
  let seed = 1;
  await assert.rejects(runDistributedRsi([{
    id: "a", evaluator, makeInput: () => input(evaluator.evaluate)
  }], {
    elitePool: createInMemoryElitePool(),
    sampler: { uniform: () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 },
    epochs: 1
  }), /grader down/);
});

test("remote clients return their fallback when the server answers an error", async () => {
  const failing = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const pool = new OmegaRemoteModelPool({ baseUrl: "http://x", fetch: failing });
  assert.equal(await pool.select(), undefined);
  assert.deepEqual(await pool.models(), []);
  const ledger = new OmegaRemoteLedger({ baseUrl: "http://x", fetch: failing });
  assert.deepEqual(await ledger.summary(), []);
  const registry = new OmegaRemoteCapabilityRegistry({ baseUrl: "http://x", fetch: failing });
  assert.equal(await registry.recordAdoption("cap-1"), false);
  assert.equal(await registry.get("csv-parser"), undefined);
});

test("recombination with no children or no winner keeps nothing", async () => {
  const a = { id: "a", genome: 1, fitness: 0.5 };
  const b = { id: "b", genome: 2, fitness: 0.6 };
  const none = await recombineLineages(a, b, { merge: () => [], evaluate: () => 1 });
  assert.equal(none.kept, false);
  assert.equal(none.reason, "merge produced no candidates");
  const weak = await recombineLineages(a, b, { merge: (x, y) => x + y, evaluate: () => 0.55 });
  assert.equal(weak.kept, false);
});

test("the lineage refuses a repeated id and an unknown parent", () => {
  const dag = createLineageDag();
  dag.add({ id: "a", parents: [], fitness: 0 });
  assert.throws(() => dag.add({ id: "a", parents: [], fitness: 0 }), /duplicate node id 'a'/);
  assert.throws(() => dag.add({ id: "b", parents: ["zz"], fitness: 0 }), /unknown parent 'zz'/);
});

test("the carried-state schema refuses a bad current version", () => {
  assert.throws(() => createConsciousnessSchema({ currentVersion: -1 }), /non-negative integer/);
});

test("selectRobustWinner needs a sampler and a threshold between 0 and 1", () => {
  const population = new BayesianSourcePopulation();
  const base = population.addVersion({ id: "base", source: "x" });
  const sampler: BayesianSampler = { uniform: () => 0.5 };
  assert.throws(() => selectRobustWinner([base], base, 0.95, undefined as unknown as BayesianSampler),
    /requires an injected sampler/);
  assert.throws(() => selectRobustWinner([base], base, 1.5, sampler), /threshold must be a probability/);
});

test("the git store drops a trait its resolver does not know", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createGitBranchStore } = await import("@omega/core");
  const root = mkdtempSync(join(tmpdir(), "unknown-trait-"));
  const repoDir = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  execFileSync("git", ["-C", repoDir, "-c", "user.name=t", "-c", "user.email=t@example.com",
    "commit", "-q", "--allow-empty", "-m", "seed"]);
  const store = createGitBranchStore({ repoDir, worktreeRoot: join(root, "trees"), resolveCapability: { resolve: () => undefined } });
  const ref = await store.fork({ id: "main", agentType: "a", branchRef: "main", genome: [], generation: 0 }, "kid", ["ghost"]);
  assert.deepEqual(store.dropped.get(ref), ["ghost"]);
  store.cleanup();
});
