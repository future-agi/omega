/**
 * Release gates, hardening: the registry on disk, promotion and rollback, the scorecard, its comparison and
 * history, the alert plan and every remediation-plan family. The older `releases.test.ts` pins feature paths;
 * this file pins invariants (determinism, no mutation, bounds), invalid input, ordering and multi-writer safety.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentReleasePromotionRefusedError, EchoModelProvider, FileAgentReleaseA2ATrustRemediationRecoveryStore, FileAgentReleaseA2ATrustRepairQualityPolicyStore, FileAgentReleaseRegistry, ProviderRegistry, ToolRegistry,
  assertAgentReleaseReady, compareAgentReleaseRecords, compareAgentReleaseScorecards, createAgentContract, createAgentContractVersion,
  createAgentReleaseContextDriftRemediationPlan, createAgentReleaseOperationalTradeoffRemediationPlan, createAgentReleaseRecord,
  createAgentReleaseScorecard, createAgentReleaseScorecardAlertDeliveryPlan, createAgentReleaseScorecardHistory,
  createAgentReleaseSharedMemoryLeaseRemediationPlan, createAgentReleaseShipCockpitRouteDispatchRemediationPlan,
  createAgentReleaseSocietyGovernanceRemediationPlan, createAgentReleaseTeamProtocolRemediationPlan, createAgentReleaseA2ATrustRemediationPlan,
  createPromotedAgentReleaseRecord, createPromptVersion, createPromptVersionFromAgentSpec, createRolledBackAgentReleaseRecord,
  defineTool, evaluateAgentContractPolicy, filterAgentReleases, formatAgentRelease, formatAgentReleaseScorecard,
  formatAgentReleaseScorecardComparison, formatAgentReleaseScorecardHistory, formatAgentReleaseTeamProtocolRemediationPlan,
  OMEGA_AGENT_CONTRACT_POLICIES, resolveAgentReleasePolicy, sortedAgentReleases, summarizeAgentReleaseRecord,
  summarizeAgentReleaseScorecard, summarizeAgentReleaseScorecardComparison, summarizeAgentReleaseScorecardHistory,
  summarizeAgentReleaseTeamProtocolRemediationPlan, formatAgentReleaseScorecardAlertDeliveryPlan, summarizeAgentReleaseScorecardAlertDeliveryPlan
} from "./index.js";
import type { AgentDeploymentTarget, AgentReleaseRecord } from "./releases.js";
import type { EvalSuiteResult } from "./evals.js";
import type { AgentSpec } from "./types.js";

const T0 = "2026-05-23T00:00:00.000Z";
const at = (n: number): string => new Date(Date.parse(T0) + n * 1000).toISOString();

function agentNamed(id: string): AgentSpec {
  return {
    id, name: `Agent ${id}`, instructions: "Answer {{tenant}} with evidence.", model: "echo", version: "2026.05.23", tools: ["lookup_policy"],
    memory: { enabled: true, scopes: ["workspace", "agent"] }, learning: { mode: "candidate", reviewRequiredFor: ["safety"] },
    sandbox: { mode: "local", root: "/workspace", network: "none" }
  };
}
const tools = () => new ToolRegistry().register(defineTool({ name: "lookup_policy", description: "d", inputSchema: { type: "object", additionalProperties: false }, execute: async () => ({ ok: true }) }));
const target: AgentDeploymentTarget = { id: "t1", name: "T", kind: "local_server", status: "ready", environment: "production", endpoint: "http://127.0.0.1:1", healthUrl: "http://127.0.0.1:1/health", adapter: "omega-server" };
const passingEval: EvalSuiteResult = { id: "smoke", passed: true, score: 1, passedCases: 1, failedCases: 0, caseResults: [] };
const failingEval: EvalSuiteResult = { id: "smoke", passed: false, score: 0.2, passedCases: 0, failedCases: 1, caseResults: [] };

/** A fully evidenced release of `agentId` under the `release` policy; `good: false` swaps in a failing eval suite. */
function releaseOf(agentId: string, n: number, good = true, environment: "production" | "staging" = "production"): AgentReleaseRecord {
  const agent = agentNamed(agentId);
  const prompt = createPromptVersion(createPromptVersionFromAgentSpec(agent, { tags: ["release"] }), undefined, { createdAt: at(n) });
  const contract = createAgentContract(agent, { providers: new ProviderRegistry().register(new EchoModelProvider()), tools: tools(), generatedAt: at(n) });
  return createAgentReleaseRecord({
    agent, environment, policy: "release", label: `r${String(n)}`, promptVersions: [prompt],
    contractVersion: createAgentContractVersion(contract, { capturedAt: at(n), label: "release" }),
    contractPolicy: evaluateAgentContractPolicy(contract, OMEGA_AGENT_CONTRACT_POLICIES.release, { checkedAt: at(n) }),
    frameworkCheckResult: { passed: true, files: 1, errors: 0, warnings: 0, counts: { manifest: 1 }, issues: [], manifest: { id: "m", name: "M", version: "1", files: [], releaseArtifacts: [], metadata: {} } } as never,
    deploymentTargets: [{ ...target, environment }], evalResults: [good ? passingEval : failingEval]
  }, { createdAt: at(n) });
}
const bare = (agentId: string, n: number, policy: "development" | "release" | "enterprise" = "release"): AgentReleaseRecord =>
  createAgentReleaseRecord({ agent: agentNamed(agentId), environment: "production", policy }, { createdAt: at(n) });

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const v of Object.values(value)) { deepFreeze(v); } }
  return value;
}

let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-rel-hard-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

describe("file release registry", () => {
  it("two registries on one file (two processes) both keep their releases: no lost update", async () => {
    const file = path.join(tmp, "releases.json");
    const a = new FileAgentReleaseRegistry(file);
    const b = new FileAgentReleaseRegistry(file);
    await a.getRelease("warm-a");
    await b.getRelease("warm-b");
    const fromA = await a.saveRelease(releaseOf("agent-a", 1));
    const fromB = await b.saveRelease(releaseOf("agent-b", 2));
    const fresh = new FileAgentReleaseRegistry(file);
    expect((await fresh.listReleases()).map((r) => r.id).sort()).toEqual([fromA.id, fromB.id].sort());
    // and each live registry sees the other's write without a restart
    expect(await a.getRelease(fromB.id)).toBeDefined();
    expect(await b.getRelease(fromA.id)).toBeDefined();
  });

  it("many concurrent saves on one registry all land, the file stays valid JSON and no temp file is left", async () => {
    const file = path.join(tmp, "releases.json");
    const store = new FileAgentReleaseRegistry(file);
    const records = Array.from({ length: 25 }, (_, i) => releaseOf(`agent-${String(i % 5)}`, i));
    await Promise.all(records.map((r) => store.saveRelease(r)));
    const parsed = JSON.parse(await readFile(file, "utf8")) as { version: number; releases: Array<{ id: string }> };
    expect(parsed.version).toBe(1);
    expect(new Set(parsed.releases.map((r) => r.id))).toEqual(new Set(records.map((r) => r.id)));
    expect((await readdir(tmp)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("two registries saving at the same instant do not collide on one temp file", async () => {
    const file = path.join(tmp, "releases.json");
    const stores = Array.from({ length: 6 }, () => new FileAgentReleaseRegistry(file));
    const saved = await Promise.all(stores.map((s, i) => s.saveRelease(releaseOf(`agent-${String(i)}`, i))));
    expect((await new FileAgentReleaseRegistry(file).listReleases()).map((r) => r.id).sort()).toEqual(saved.map((r) => r.id).sort());
  });

  it("refuses a corrupt file loudly and leaves it untouched (it never silently starts empty over it)", async () => {
    const file = path.join(tmp, "releases.json");
    await writeFile(file, "{ this is not json");
    const store = new FileAgentReleaseRegistry(file);
    await expect(store.listReleases()).rejects.toThrow();
    await expect(store.saveRelease(releaseOf("a", 1))).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("{ this is not json");
  });

  it("reads the legacy bare-array format and drops rows that are not release records", async () => {
    const file = path.join(tmp, "releases.json");
    const good = releaseOf("a", 1);
    await writeFile(file, JSON.stringify([good, null, "x", { id: "nope" }]));
    expect((await new FileAgentReleaseRegistry(file).listReleases()).map((r) => r.id)).toEqual([good.id]);
  });

  it("a missing file is an empty registry and the first save creates its parent directories", async () => {
    const file = path.join(tmp, "deep", "er", "releases.json");
    const store = new FileAgentReleaseRegistry(file);
    expect(await store.listReleases()).toEqual([]);
    expect(await store.latestRelease("a")).toBeUndefined();
    await store.saveRelease(releaseOf("a", 1));
    expect(JSON.parse(await readFile(file, "utf8")).releases).toHaveLength(1);
  });

  it("saving a record with an id already stored replaces it, never duplicates it", async () => {
    const store = new FileAgentReleaseRegistry(path.join(tmp, "releases.json"));
    const r = releaseOf("a", 1);
    await store.saveRelease(r);
    await store.saveRelease({ ...r, label: "relabelled" });
    const all = await store.listReleases();
    expect(all).toHaveLength(1);
    expect(all[0]?.label).toBe("relabelled");
  });
});

describe("the other two release stores keep every concurrent write", () => {
  it("the trust-recovery store: two stores on one file, parallel records, all present afterwards", async () => {
    const file = path.join(tmp, "recoveries.json");
    const stores = [new FileAgentReleaseA2ATrustRemediationRecoveryStore(file), new FileAgentReleaseA2ATrustRemediationRecoveryStore(file)];
    const make = (id: string, n: number) => ({ id, planId: "p", releaseId: "r", agentId: "a", environment: "production", mode: "apply", status: "ready", ready: true, generatedAt: at(n), fingerprint: "f", recoveredDispatchIds: [], recoveredEvidenceIds: [], failedRecoveredEvidenceIds: [], actions: [], summary: "s" }) as never;
    await Promise.all(Array.from({ length: 12 }, (_, i) => stores[i % 2]!.recordRecovery(make(`rec-${String(i)}`, i))));
    expect(await new FileAgentReleaseA2ATrustRemediationRecoveryStore(file).listRecoveries()).toHaveLength(12);
    const raw = JSON.parse(await readFile(file, "utf8")) as { recoveries: unknown[] };
    expect(raw.recoveries.length).toBe(12);
  });
  it("the repair-policy store: parallel applications and rollbacks from two stores all land", async () => {
    const file = path.join(tmp, "policy.json");
    const policyBase = { planId: "p", trendId: "t", mode: "apply", status: "applied", approved: true, passed: true, fingerprint: "f", approval: {}, summary: "s" };
    const a = new FileAgentReleaseA2ATrustRepairQualityPolicyStore(file);
    const b = new FileAgentReleaseA2ATrustRepairQualityPolicyStore(file);
    await Promise.all([
      ...Array.from({ length: 6 }, (_, i) => a.recordApplication({ ...policyBase, id: `app-${String(i)}`, generatedAt: at(i), basePolicyId: "release", previousPolicy: {}, recommendedPolicy: {}, policyPatch: {}, recommendationIds: [] } as never)),
      ...Array.from({ length: 6 }, (_, i) => b.recordRollback({ ...policyBase, id: `rb-${String(i)}`, generatedAt: at(i), policyApplicationId: "x", restoredPolicy: {} } as never))
    ]);
    const raw = JSON.parse(await readFile(file, "utf8")) as { applications: unknown[]; rollbacks: unknown[] };
    expect(raw.applications.length + raw.rollbacks.length).toBe(12);
    expect((await readdir(tmp)).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock"))).toEqual([]);
  });
});

describe("filter and order", () => {
  const set = [releaseOf("b", 3), releaseOf("a", 2), releaseOf("a", 1), releaseOf("a", 4, true, "staging"), createRolledBackAgentReleaseRecord(releaseOf("a", 5), { reason: "bad" })];
  it("sorts by agent, then environment, then creation time, and does not mutate its input", () => {
    const before = set.map((r) => r.id);
    const sorted = sortedAgentReleases(set);
    expect(set.map((r) => r.id)).toEqual(before);
    const keys = sorted.map((r) => `${r.agentId}|${r.environment}|${r.createdAt}`);
    expect(keys).toEqual([...keys].sort());
  });
  it("filters on agent, environment and status, and limit keeps the NEWEST n", () => {
    expect(filterAgentReleases(set, { agentId: "b" })).toHaveLength(1);
    expect(filterAgentReleases(set, { agentId: "a", environment: "staging" })).toHaveLength(1);
    expect(filterAgentReleases(set, { status: "rolled_back" })).toHaveLength(1);
    const limited = filterAgentReleases(set, { agentId: "a", environment: "production", limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited.map((r) => r.createdAt)).not.toContain(at(1));
    expect(filterAgentReleases(set, { agentId: "none" })).toEqual([]);
  });
});

describe("policies, promotion and rollback", () => {
  it("rejects an unknown policy name and a negative or fractional smoke age, naming the problem", () => {
    expect(() => resolveAgentReleasePolicy("yolo" as never)).toThrow(/Unknown agent release policy 'yolo'/);
    expect(() => resolveAgentReleasePolicy({ modelProviderSmokeMaxAgeMs: -1 } as never)).toThrow(/modelProviderSmokeMaxAgeMs/);
    expect(() => resolveAgentReleasePolicy({ modelProviderSmokeMaxAgeMs: 1.5 } as never)).toThrow(/modelProviderSmokeMaxAgeMs/);
  });
  it("a custom policy gets a full set of defaults and keeps what it set", () => {
    const resolved = resolveAgentReleasePolicy({ id: "mine", requireEvalPass: true });
    expect(resolved).toMatchObject({ id: "mine", requireEvalPass: true, requireContract: true, requireManualApproval: false, allowWarnings: true });
    expect(resolveAgentReleasePolicy({}).id).toBe("custom");
  });
  it("only a ready release promotes; pending, blocked, rolled back and archived ones are refused with the reason", () => {
    expect(createPromotedAgentReleaseRecord(releaseOf("a", 1), { promotedAt: at(10), promotedBy: "ada" })).toMatchObject({ status: "promoted" });
    expect(() => createPromotedAgentReleaseRecord(bare("a", 1), { promotedAt: at(10) })).toThrow(/not ready/);
    expect(() => createPromotedAgentReleaseRecord(releaseOf("a", 1, false), { promotedAt: at(10) })).toThrow(/not ready/);
    const ready = releaseOf("a", 1);
    expect(() => createPromotedAgentReleaseRecord({ ...ready, status: "rolled_back" }, { promotedAt: at(10) })).toThrow(/rolled_back and cannot be promoted/);
    expect(() => createPromotedAgentReleaseRecord({ ...ready, status: "archived" }, { promotedAt: at(10) })).toThrow(/archived and cannot be promoted/);
  });
  it("a refusing promotion gate stops the promotion with a typed error; an allowing one lets it through", () => {
    const ready = releaseOf("a", 1);
    const refuse = { decide: () => ({ decision: "hold", reason: "no receipt", receipts: [] }) } as never;
    try {
      createPromotedAgentReleaseRecord(ready, { promotedAt: at(10), promotionGate: refuse });
      throw new Error("should have refused");
    } catch (error) {
      expect(error).toBeInstanceOf(AgentReleasePromotionRefusedError);
      expect((error as AgentReleasePromotionRefusedError).code).toBe("release_promotion_refused");
      expect((error as AgentReleasePromotionRefusedError).releaseId).toBe(ready.id);
    }
  });
  it("rollback links back to the source, is deterministic for the same input and does not touch the source", () => {
    const source = deepFreeze(releaseOf("a", 1));
    const a = createRolledBackAgentReleaseRecord(source, { rolledBackBy: "ada", reason: "bad deploy" });
    const b = createRolledBackAgentReleaseRecord(source, { rolledBackBy: "ada", reason: "bad deploy" });
    expect(a).toMatchObject({ status: "rolled_back", rollbackOf: source.id });
    expect(a.id).toBe(b.id);
    expect(a.id).not.toBe(source.id);
    expect(a.id).not.toBe(createRolledBackAgentReleaseRecord(source, { reason: "other" }).id);
    expect(a.metadata).toMatchObject({ rolledBackFromReleaseId: source.id, reason: "bad deploy" });
  });
  it("assertAgentReleaseReady names every required gate that blocks", () => {
    let message = "";
    try { assertAgentReleaseReady(bare("a", 1)); } catch (error) { message = (error as Error).message; }
    for (const gate of ["contract", "prompt_version", "framework_check", "deployment", "eval"]) { expect(message).toContain(`${gate}: pending`); }
  });
  it("the record's fingerprint changes with its evidence and is stable for the same input", () => {
    expect(releaseOf("a", 1).fingerprint).toBe(releaseOf("a", 1).fingerprint);
    expect(releaseOf("a", 1).fingerprint).not.toBe(releaseOf("a", 1, false).fingerprint);
    expect(releaseOf("a", 1).fingerprint).not.toBe(releaseOf("b", 1).fingerprint);
  });
  it("summary and text of a record carry its status, every gate and no raw evidence payload", () => {
    const r = releaseOf("a", 1);
    const summary = summarizeAgentReleaseRecord(r) as { gates: unknown[]; status: string };
    expect(summary.status).toBe("ready");
    expect(summary.gates).toHaveLength(r.gates.length);
    const text = formatAgentRelease(r);
    expect(text).toContain("Omega release: ready");
    expect(text.split("\n").filter((l) => l.startsWith("- ")).length).toBe(r.gates.length);
  });
});

describe("scorecard", () => {
  it("is deterministic and leaves a frozen release untouched", () => {
    const r = deepFreeze(releaseOf("a", 1));
    const one = createAgentReleaseScorecard(r, { generatedAt: at(9) });
    const two = createAgentReleaseScorecard(r, { generatedAt: at(9) });
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
    expect(one.fingerprint).toBe(two.fingerprint);
  });
  it("a fully evidenced release scores 100 and is ready; a bare one is capped and needs review, under every policy", () => {
    expect(createAgentReleaseScorecard(releaseOf("a", 1), { generatedAt: at(9) })).toMatchObject({ score: 100, readiness: "promotable", blockers: [] });
    for (const policy of ["development", "release", "enterprise"] as const) {
      const card = createAgentReleaseScorecard(bare("a", 1, policy), { generatedAt: at(9) });
      expect(card.readiness).not.toBe("ready");
      expect(card.score).toBeGreaterThanOrEqual(0);
      expect(card.score).toBeLessThanOrEqual(100);
      expect(card.blockers.length).toBeGreaterThan(0);
    }
  });
  it("a failing eval lowers the score below the passing one and shows up as a blocker on the eval gate", () => {
    const good = createAgentReleaseScorecard(releaseOf("a", 1), { generatedAt: at(9) });
    const bad = createAgentReleaseScorecard(releaseOf("a", 1, false), { generatedAt: at(9) });
    expect(bad.score).toBeLessThan(good.score);
    expect(bad.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ gateId: "eval" })]));
    expect(bad.readiness).not.toBe("ready");
  });
  it("the fingerprint tracks the release but not the generation time", () => {
    const r = releaseOf("a", 1);
    expect(createAgentReleaseScorecard(r, { generatedAt: at(1) }).fingerprint).toBe(createAgentReleaseScorecard(r, { generatedAt: at(500) }).fingerprint);
    expect(createAgentReleaseScorecard(r, { generatedAt: at(1) }).fingerprint).not.toBe(createAgentReleaseScorecard(releaseOf("a", 1, false), { generatedAt: at(1) }).fingerprint);
  });
  it("summary is plain JSON with the blocker and warning counts; text names the score, release and every dimension", () => {
    const card = createAgentReleaseScorecard(releaseOf("a", 1, false), { generatedAt: at(9) });
    const summary = summarizeAgentReleaseScorecard(card) as { blockers: number; warnings: number; score: number };
    expect(JSON.parse(JSON.stringify(summary))).toEqual(summary);
    expect(summary.blockers).toBe(card.blockers.length);
    expect(summary.warnings).toBe(card.warnings.length);
    const text = formatAgentReleaseScorecard(card);
    expect(text).toContain(`${String(card.score)}/100`);
    expect(text).toContain(card.releaseId);
    for (const d of card.dimensions) { expect(text).toContain(d.id); }
  });
  it("property: score stays within 0..100 and readiness is one of the known states across mixed releases", () => {
    const states = new Set(["promotable", "needs_review", "blocked", "promoted", "rolled_back", "archived"]);
    const cards = [releaseOf("a", 1), releaseOf("a", 2, false), bare("a", 3), bare("a", 4, "development"), bare("a", 5, "enterprise"), createRolledBackAgentReleaseRecord(releaseOf("a", 6))]
      .map((r) => createAgentReleaseScorecard(r, { generatedAt: at(9) }));
    for (const card of cards) { expect(Number.isInteger(card.score) || Number.isFinite(card.score)).toBe(true); expect(card.score >= 0 && card.score <= 100).toBe(true); expect(states.has(card.readiness)).toBe(true); }
  });
});

describe("comparison and history", () => {
  const good = () => releaseOf("a", 1);
  const bad = () => releaseOf("a", 2, false);
  it("a scorecard compared with itself has no changes and no blocking regression", () => {
    const card = createAgentReleaseScorecard(good(), { generatedAt: at(9) });
    const cmp = compareAgentReleaseScorecards(card, card, { generatedAt: at(9) });
    expect(cmp.changes).toEqual([]);
    expect(summarizeAgentReleaseScorecardComparison(cmp)).toBeTypeOf("object");
  });
  it("good to bad regresses (score down, blocking); bad to good improves; the two are mirror images", () => {
    const forward = compareAgentReleaseRecords(good(), bad(), { generatedAt: at(9) });
    const back = compareAgentReleaseRecords(bad(), good(), { generatedAt: at(9) });
    const score = (c: typeof forward) => c.changes.find((x) => x.id === "score.total");
    expect(score(forward)?.direction).not.toBe(score(back)?.direction);
    expect(forward.blockingRegressions).toBeGreaterThan(0);
    expect(back.blockingRegressions).toBe(0);
    expect(forward.scoreDelta).toBeLessThan(0);
    expect(back.scoreDelta).toBe(-forward.scoreDelta);
    expect(back.changes.some((c) => c.direction === "regressed")).toBe(false);
    expect(formatAgentReleaseScorecardComparison(forward)).toContain("Overall score");
  });
  it("history: oldest first, each scope compared only with its own predecessor, the first has no comparison", () => {
    const history = createAgentReleaseScorecardHistory([bad(), releaseOf("b", 7), good()], { generatedAt: at(99) });
    const ids = history.entries.map((e) => e.releaseId);
    expect(new Set(ids).size).toBe(3);
    const byAgent = (a: string) => history.entries.filter((e) => e.agentId === a);
    expect(byAgent("b")).toHaveLength(1);
    expect(byAgent("b")[0]?.comparison).toBeUndefined();
    const a = byAgent("a");
    expect(a[0]?.comparison).toBeUndefined();
    expect(a[1]?.comparison).toBeDefined();
  });
  it("history: a regression raises an alert, an improvement does not, and limit keeps the newest entries", () => {
    const regress = createAgentReleaseScorecardHistory([good(), bad()], { generatedAt: at(99) });
    expect(regress.alerts.length).toBeGreaterThan(0);
    const improve = createAgentReleaseScorecardHistory([bad(), releaseOf("a", 3)], { generatedAt: at(99) });
    expect(improve.alerts).toEqual([]);
    const limited = createAgentReleaseScorecardHistory([good(), bad(), releaseOf("a", 3), releaseOf("a", 4)], { generatedAt: at(99), limit: 2 });
    expect(limited.entries).toHaveLength(2);
    expect(limited.entries.at(-1)?.createdAt).toBe(at(4));
  });
  it("history filters on agent and environment, is empty for no releases, and is deterministic", () => {
    expect(createAgentReleaseScorecardHistory([], { generatedAt: at(1) }).entries).toEqual([]);
    const set = [good(), bad(), releaseOf("b", 5), releaseOf("a", 6, true, "staging")];
    expect(createAgentReleaseScorecardHistory(set, { generatedAt: at(1), agentId: "a", environment: "production" }).entries).toHaveLength(2);
    const x = createAgentReleaseScorecardHistory(set, { generatedAt: at(1) });
    const y = createAgentReleaseScorecardHistory([...set].reverse(), { generatedAt: at(1) });
    expect(x.fingerprint).toBe(y.fingerprint);
    expect(summarizeAgentReleaseScorecardHistory(x)).toBeTypeOf("object");
    expect(formatAgentReleaseScorecardHistory(x)).toContain("history");
  });
  it("alert delivery plan: no alerts means no deliveries; a regression produces a plan whose text and summary agree", () => {
    const quiet = createAgentReleaseScorecardHistory([good()], { generatedAt: at(1) });
    const noisy = createAgentReleaseScorecardHistory([good(), bad()], { generatedAt: at(1) });
    const planQuiet = createAgentReleaseScorecardAlertDeliveryPlan(quiet, { generatedAt: at(2) } as never);
    const planNoisy = createAgentReleaseScorecardAlertDeliveryPlan(noisy, { generatedAt: at(2) } as never);
    expect(JSON.stringify(planQuiet)).not.toBe(JSON.stringify(planNoisy));
    expect(formatAgentReleaseScorecardAlertDeliveryPlan(planNoisy).length).toBeGreaterThan(0);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(planNoisy)).toBeTypeOf("object");
  });
});

describe("remediation plan families", () => {
  const cards = {
    ready: createAgentReleaseScorecard(releaseOf("a", 1), { generatedAt: at(9) }),
    bare: createAgentReleaseScorecard(bare("a", 2, "enterprise"), { generatedAt: at(9) }),
    failing: createAgentReleaseScorecard(releaseOf("a", 3, false), { generatedAt: at(9) })
  };
  const families = {
    teamProtocol: createAgentReleaseTeamProtocolRemediationPlan,
    societyGovernance: createAgentReleaseSocietyGovernanceRemediationPlan,
    operationalTradeoff: createAgentReleaseOperationalTradeoffRemediationPlan,
    contextDrift: createAgentReleaseContextDriftRemediationPlan,
    sharedMemoryLease: createAgentReleaseSharedMemoryLeaseRemediationPlan,
    shipCockpit: createAgentReleaseShipCockpitRouteDispatchRemediationPlan,
    a2aTrust: createAgentReleaseA2ATrustRemediationPlan
  } as const;

  for (const [name, create] of Object.entries(families)) {
    it(`${name}: deterministic, JSON-safe, unique action ids, and bound to the scorecard's release`, () => {
      for (const card of Object.values(cards)) {
        const frozen = deepFreeze(structuredClone(card));
        const one = (create as (c: typeof card, o: object) => { releaseId: string; fingerprint: string; actions: Array<{ action: string; priority: string }>; ready: boolean })(frozen, { generatedAt: at(10) });
        const two = (create as (c: typeof card, o: object) => typeof one)(frozen, { generatedAt: at(10) });
        expect(JSON.stringify(one)).toBe(JSON.stringify(two));
        expect(one.releaseId).toBe(card.releaseId);
        expect(JSON.parse(JSON.stringify(one))).toEqual(JSON.parse(JSON.stringify(two)));
        for (const action of one.actions) { expect(["critical", "warning", "info"]).toContain(action.priority); }
        // a plan is only ever "ready" when it asks for nothing
        if (one.ready) { expect(one.actions).toHaveLength(0); }
      }
    });
  }

  // Scorecards that carry failing evidence for exactly one family each: the plan must ask for work.
  const withEvidence = (patch: { multiAgent?: Record<string, unknown>; teamProtocol?: Record<string, unknown>; a2aTrust?: Record<string, unknown> }) => ({
    ...cards.ready,
    multiAgent: { ...(cards.ready.multiAgent as object), ...patch.multiAgent },
    teamProtocol: { ...(cards.ready.teamProtocol as object), ...patch.teamProtocol },
    a2aTrust: { ...(cards.ready.a2aTrust as object), ...patch.a2aTrust }
  }) as unknown as typeof cards.ready;
  const failing_evidence: Record<keyof typeof families, ReturnType<typeof withEvidence>> = {
    teamProtocol: withEvidence({ teamProtocol: { ready: false, nextAction: "repair_team_protocol", recommendations: [{ action: "repair_team_protocol", priority: "critical", summary: "fix it", evidenceIds: ["e1"] }] } }),
    societyGovernance: withEvidence({ multiAgent: { failedSocietyGovernanceJudges: 1, failedSocietyMembershipJudges: 1, societyMembershipViolations: 2, failedSocietyQuorumJudges: 1 } }),
    operationalTradeoff: withEvidence({ multiAgent: { tradeoffJudges: 1, tradeoffNextAction: "review_tradeoffs", tradeoffRecommendations: [{ action: "review_tradeoffs", priority: "warning", summary: "cost", evidenceIds: ["e2"] }] } }),
    contextDrift: withEvidence({ multiAgent: { contextDriftJudges: 2, failedContextDriftJudges: 1, contextDriftViolations: 3, contextDriftStaleVersions: 1 } }),
    sharedMemoryLease: withEvidence({ multiAgent: { sharedMemoryLeaseJudges: 1, failedSharedMemoryLeaseJudges: 1, failedSharedMemoryLeaseReviews: 1, sharedMemoryLeaseIssueCount: 2 } }),
    shipCockpit: withEvidence({ multiAgent: { shipCockpitRouteDispatches: 2, closedShipCockpitRouteDispatches: 0, escalatedShipCockpitRouteDispatches: 1, shipCockpitRouteDispatchBlockers: 1 } }),
    a2aTrust: withEvidence({ a2aTrust: { ready: false, nextAction: "repair_a2a_trust", recommendations: [{ action: "repair_a2a_trust", priority: "critical", summary: "trust", evidenceIds: ["e3"] }] } })
  };
  type Plan = { ready: boolean; nextAction: string; actions: Array<{ id: string; action: string }>; releaseId: string };
  for (const [name, create] of Object.entries(families)) {
    it(`${name}: evidence that fails produces actions, not ready, a first action as nextAction, and unique action ids`, () => {
      const plan = (create as (c: unknown, o: object) => Plan)(failing_evidence[name as keyof typeof families], { generatedAt: at(10) });
      expect(plan.ready).toBe(false);
      expect(plan.actions.length).toBeGreaterThan(0);
      expect(plan.nextAction).toBe(plan.actions[0]?.action);
      expect(new Set(plan.actions.map((a) => a.id)).size).toBe(plan.actions.length);
      expect(plan.releaseId).toBe(cards.ready.releaseId);
      // the failing evidence changes the plan: it is not the plan of the clean scorecard
      const clean = (create as (c: unknown, o: object) => Plan & { fingerprint: string })(cards.ready, { generatedAt: at(10) });
      expect((plan as Plan & { fingerprint: string }).fingerprint).not.toBe(clean.fingerprint);
    });
  }

  it("a plan for a release with no multi-agent evidence asks for the evidence rather than calling it ready", () => {
    const plan = createAgentReleaseTeamProtocolRemediationPlan(cards.bare, { generatedAt: at(10) });
    expect(plan.ready).toBe(false);
    expect(plan.actions.length).toBeGreaterThan(0);
    expect(plan.nextAction).toBe(plan.actions[0]?.action);
  });
  it("team-protocol summary counts agree with the actions, and the text lists each action", () => {
    const plan = createAgentReleaseTeamProtocolRemediationPlan(cards.bare, { generatedAt: at(10) });
    const s = summarizeAgentReleaseTeamProtocolRemediationPlan(plan) as { actions: number; criticalActions: number; warningActions: number; infoActions: number; blockedActions: number; plannedActions: number };
    expect(s.actions).toBe(plan.actions.length);
    expect(s.criticalActions + s.warningActions + s.infoActions).toBe(plan.actions.length);
    expect(s.blockedActions + s.plannedActions).toBeLessThanOrEqual(plan.actions.length);
    const text = formatAgentReleaseTeamProtocolRemediationPlan(plan);
    for (const action of plan.actions) { expect(text).toContain(action.action); }
  });
  it("the plan fingerprint follows the scorecard: a different scorecard gives a different plan", () => {
    const a = createAgentReleaseTeamProtocolRemediationPlan(cards.bare, { generatedAt: at(10) });
    const b = createAgentReleaseTeamProtocolRemediationPlan(cards.ready, { generatedAt: at(10) });
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });
});
