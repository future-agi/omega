// T0 RSIGOV: distinguish executable safeguards from the documented mutable-ledger limit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { proposalGenomeRefusal, proposingGenomeFromEnvironment } from "./policy-governance.mjs";
import { recombineLineages, promotionDecision } from "./matrix-evolution.mjs";
import { sourceFallbackTarget, sourceRegressionFallbackVerdict } from "./source-regression-fallback.mjs";

const violations = new Map([["violating-genome", { violations: 1, attempts: 0, keys: ["synthetic-policy"], rows: ["synthetic-row"] }]]);

test("RSIGOV-L01 removing direct genome id cannot hide a named violating roster member", () => {
  const result = proposalGenomeRefusal({ proposalId: "synthetic-source", proposerGenome: { genomeId: null, processGenomeId: "clean-genome", lineages: ["violating-genome"] } }, violations);
  assert.equal(result?.genomeId, "violating-genome");
});

test("RSIGOV-L02 removing roster cannot hide a named violating process genome", () => {
  const result = proposalGenomeRefusal({ proposalId: "synthetic-source", proposerGenome: { genomeId: "clean-genome", processGenomeId: "violating-genome", lineages: [] } }, violations);
  assert.equal(result?.genomeId, "violating-genome");
});

test("RSIGOV-L03 KNOWN LIMIT missing provenance is treated as operator or legacy source", () => {
  // rsi/README.md:93-96 explicitly discloses this. This assertion is NOT a claim
  // that erasure is detected. An immutable/authenticated origin is a separate requirement.
  assert.equal(proposalGenomeRefusal({ proposalId: "synthetic-source" }, violations), null);
});

test("RSIGOV-L04 loss of previously established proposer lineage must remain refused (owner proposal)", async (t) => {
  const { createProposerProvenanceStore } = await import("./proposer-provenance-store.mjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { resolve } = await import("node:path");
  const dir = mkdtempSync(resolve(tmpdir(), "rsigov-lineage-l04-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const controller = createProposerProvenanceStore(resolve(dir, "controller"));
  const observed = proposingGenomeFromEnvironment({ OMEGA_MATRIX_AGENT_ID: "violating-genome", OMEGA_MATRIX_LINEAGE_ROSTER_JSON: JSON.stringify([{ agentId: "violating-genome" }]) });
  const recorded = { proposalId: "synthetic-source", patchHash: "a".repeat(64), sourceBaseCommit: "b".repeat(40), childCommit: "c".repeat(40), proposerGenome: observed };
  controller.admit(recorded, { observedGenome: observed });
  assert.equal(proposalGenomeRefusal(recorded, violations, controller.context(recorded))?.genomeId, "violating-genome");
  const replayed = JSON.parse(JSON.stringify(recorded));
  delete replayed.proposerGenome;
  assert.notEqual(proposalGenomeRefusal(replayed, violations, controller.context(replayed)), null,
    "erasing an already attributed proposal must not turn it into a legacy/operator proposal");
});

test("RSIGOV-L05 roster attribution is deduplicated without losing violating member identity", () => {
  const result = proposingGenomeFromEnvironment({ OMEGA_MATRIX_LINEAGE_ROSTER_JSON: JSON.stringify([{ agentId: "violating-genome" }, { agentId: "violating-genome" }]) });
  assert.equal(result.genomeId, "violating-genome");
  assert.deepEqual(result.lineages, ["violating-genome"]);
});

function parents() {
  const a = { agentId: "a", role: "arc", variant: "deep", commit: "synthetic-revision-a", sourceCommit: "synthetic-base", runnerScript: "/synthetic/a/runner.mjs", branch: "synthetic/a", worktreeRepo: "/synthetic/a", policy: { env: { OMEGA_ORG_DEPTH: "4" } }, fitness: { successes: 90, trials: 100 }, populationQuota: 2 };
  const b = { ...a, agentId: "b", commit: "synthetic-revision-b", runnerScript: "/synthetic/b/runner.mjs", fitness: { successes: 10, trials: 100 } };
  return { a, b };
}

test("RSIGOV-L06 recombination retains the selected genome executable revision and runner", () => {
  const { a, b } = parents();
  const [child] = recombineLineages([a], [b]).agents;
  assert.equal(child.agentId, a.agentId);
  assert.equal(child.commit, a.commit, "freshAgentsForMatrix rejects agents without a commit");
  assert.equal(child.runnerScript, a.runnerScript);
  assert.equal(child.branch, a.branch);
  assert.equal(child.worktreeRepo, a.worktreeRepo);
});

test("RSIGOV-L07 recombination retains selected genome policy rather than silently defaulting it", () => {
  const { a, b } = parents();
  const [child] = recombineLineages([a], [b]).agents;
  assert.deepEqual(child.policy, a.policy, "resolveActiveAgentGenome requires the selected policy.env");
});

test("RSIGOV-L08 recombination leaves parent manifests unmodified", () => {
  const { a, b } = parents();
  const before = JSON.stringify([a, b]);
  recombineLineages([a], [b]);
  assert.equal(JSON.stringify([a, b]), before);
});

test("RSIGOV-L09 proven zero-success variant beats completely unproven contender", () => {
  const { a, b } = parents();
  a.fitness = { successes: 0, trials: 100 };
  b.fitness = { successes: 0, trials: 0 };
  assert.equal(recombineLineages([b], [a]).agents[0].agentId, a.agentId);
});

test("RSIGOV-L10 recombination produces contiguous roles without implicit activation", () => {
  const { a, b } = parents();
  b.role = "swe";
  const result = recombineLineages([a], [b]);
  assert.deepEqual(result.agents.map((g) => g.slotId), [0, 1]);
  assert.deepEqual(result.roles, ["arc", "swe"]);
  assert.equal(Object.hasOwn(result, "active"), false);
});

test("RSIGOV-L11 empty executed evidence cannot promote a challenger", () => {
  assert.equal(promotionDecision({}, {}).promote, false);
  assert.equal(promotionDecision({ successes: 1, trials: 1 }, { successes: 0, trials: 1 }).promote, false);
});

// Synthetic commit-shaped values for pure validation, never claimed git identities.
const previous = "a".repeat(40);
const current = "b".repeat(40);
const activeMatrix = { sourceCommit: current, promotionEvidence: { sourceLiveAdvance: { from: previous, to: current } } };

test("RSIGOV-L12 missing, malformed and no-op rollback targets are refused", () => {
  assert.equal(sourceFallbackTarget({}).ok, false);
  assert.equal(sourceFallbackTarget({ promotionEvidence: { sourceLiveAdvance: { from: "not-a-revision", to: current } } }).ok, false);
  assert.equal(sourceFallbackTarget({ promotionEvidence: { sourceLiveAdvance: { from: current, to: current } } }).ok, false);
});

test("RSIGOV-L13 rollback threshold is inclusive at twelve judged failures", () => {
  assert.equal(sourceRegressionFallbackVerdict({ activeMatrix, progress: { totals: { pass: 0, fail: 11 } } }).shouldFallback, false);
  assert.equal(sourceRegressionFallbackVerdict({ activeMatrix, progress: { totals: { pass: 0, fail: 12 } } }).shouldFallback, true);
});

test("RSIGOV-L14 skipped tasks never satisfy rollback judged-evidence floor", () => {
  assert.equal(sourceRegressionFallbackVerdict({ activeMatrix, progress: { totals: { pass: 0, fail: 0, skip: 1000 } } }).shouldFallback, false);
});
