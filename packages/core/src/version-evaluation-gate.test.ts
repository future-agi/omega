import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertValueFreeReceiptBody,
  canonicalDefinitionDigest,
  decidePublication,
  decideRollback,
  evaluationSuiteId,
  fixtureVersionEvaluationPort,
  validateEvaluationResult,
  versionGateReceipt,
  type CaseVerdict,
  type EvaluationDatasetRef,
  type EvaluationGatePolicy,
  type PinnedAgentVersion,
  type VersionEvaluationRequest,
  type VersionEvaluationResult,
  type VersionGateReceipt
} from "./version-evaluation-gate.js";
import { decideVersionRollback } from "./index.js";
import type { JsonObject } from "./types.js";

const TARGET: PinnedAgentVersion = { agentId: "agent-1", version: 3, definitionDigest: "d".repeat(64) };
const DATASET: EvaluationDatasetRef = { source: "dsx", datasetId: "ds-1", datasetVersion: "v7" };
const NOW = Date.parse("2026-01-02T00:00:00.000Z");

function request(overrides: Partial<VersionEvaluationRequest> = {}): VersionEvaluationRequest {
  return { evaluationId: "eval-1", target: { ...TARGET }, dataset: { ...DATASET }, ...overrides };
}

function result(
  verdicts: readonly CaseVerdict[],
  overrides: Partial<VersionEvaluationResult> = {}
): VersionEvaluationResult {
  const caseIds = verdicts.map((_, i) => `case-${i}`);
  return {
    evaluationId: "eval-1",
    target: { ...TARGET },
    dataset: { ...DATASET, caseIds },
    verdicts: verdicts.map((verdict, i) => ({ caseId: `case-${i}`, verdict })),
    adapter: { name: "test", version: "1" },
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:10:00.000Z",
    ...overrides
  };
}

const POLICY: EvaluationGatePolicy = { source: "dsx", datasetId: "ds-1", minPassRate: 0.75, minCases: 4 };

describe("R1 validateEvaluationResult verdict shape", () => {
  it("accepts exactly one verdict per case id", () => {
    expect(validateEvaluationResult(request(), result(["pass", "fail", "error", "pass"]))).toEqual({ ok: true });
  });

  it("R1 rejects a missing verdict", () => {
    const r = result(["pass", "pass"]);
    const bad = { ...r, verdicts: r.verdicts.slice(0, 1) };
    expect(validateEvaluationResult(request(), bad)).toEqual({ ok: false, reason: "invalid_verdicts" });
  });

  it("R1 rejects a duplicate verdict", () => {
    const r = result(["pass", "pass"]);
    const bad = { ...r, verdicts: [r.verdicts[0]!, r.verdicts[0]!] };
    expect(validateEvaluationResult(request(), bad)).toEqual({ ok: false, reason: "invalid_verdicts" });
  });

  it("R1 rejects an extra verdict", () => {
    const r = result(["pass"]);
    const bad = { ...r, verdicts: [...r.verdicts, { caseId: "other", verdict: "pass" as const }] };
    expect(validateEvaluationResult(request(), bad)).toEqual({ ok: false, reason: "invalid_verdicts" });
  });

  it("R1 rejects empty and duplicate case ids", () => {
    const empty = { ...result([]), verdicts: [] };
    expect(validateEvaluationResult(request(), empty)).toEqual({ ok: false, reason: "invalid_verdicts" });
    const dup = result(["pass", "pass"]);
    const bad = { ...dup, dataset: { ...dup.dataset, caseIds: ["case-0", "case-0"] } };
    expect(validateEvaluationResult(request(), bad)).toEqual({ ok: false, reason: "invalid_verdicts" });
  });

  it("R1 rejects an unknown verdict value and a non-finite score", () => {
    const r = result(["pass"]);
    const unknown = { ...r, verdicts: [{ caseId: "case-0", verdict: "skip" as unknown as CaseVerdict }] };
    expect(validateEvaluationResult(request(), unknown)).toEqual({ ok: false, reason: "invalid_verdicts" });
    const nan = { ...r, verdicts: [{ caseId: "case-0", verdict: "pass" as const, score: Number.NaN }] };
    expect(validateEvaluationResult(request(), nan)).toEqual({ ok: false, reason: "invalid_verdicts" });
  });
});

describe("R2 validateEvaluationResult binding", () => {
  it("R2 rejects another agent id or version as version_mismatch", () => {
    expect(validateEvaluationResult(request(), result(["pass"], { target: { ...TARGET, agentId: "agent-2" } }))).toEqual({
      ok: false,
      reason: "version_mismatch"
    });
    expect(validateEvaluationResult(request(), result(["pass"], { target: { ...TARGET, version: 4 } }))).toEqual({
      ok: false,
      reason: "version_mismatch"
    });
  });

  it("R2 rejects another definition digest as digest_mismatch", () => {
    expect(
      validateEvaluationResult(request(), result(["pass"], { target: { ...TARGET, definitionDigest: "e".repeat(64) } }))
    ).toEqual({ ok: false, reason: "digest_mismatch" });
  });

  it("R2 rejects another dataset source, id or version as dataset_mismatch", () => {
    for (const dataset of [
      { ...DATASET, source: "fixture" as const },
      { ...DATASET, datasetId: "ds-2" },
      { ...DATASET, datasetVersion: "v8" }
    ]) {
      const r = result(["pass"]);
      expect(validateEvaluationResult(request(), { ...r, dataset: { ...dataset, caseIds: r.dataset.caseIds } })).toEqual({
        ok: false,
        reason: "dataset_mismatch"
      });
    }
  });

  it("R2 rejects another evaluation id as invalid_verdicts", () => {
    expect(validateEvaluationResult(request(), result(["pass"], { evaluationId: "eval-2" }))).toEqual({
      ok: false,
      reason: "invalid_verdicts"
    });
  });
});

describe("evaluationSuiteId", () => {
  it("joins the dataset id and version", () => {
    expect(evaluationSuiteId(DATASET)).toBe("ds-1@v7");
  });
});

describe("R3 decidePublication", () => {
  const entry = (verdicts: readonly CaseVerdict[], over: Partial<VersionEvaluationResult> = {}) => ({
    request: request({ evaluationId: over.evaluationId ?? "eval-1" }),
    result: result(verdicts, over)
  });

  it("R3 allows a passing evaluation and reports the rate and case count", () => {
    expect(decidePublication(POLICY, TARGET, [entry(["pass", "pass", "pass", "fail"])], NOW)).toEqual({
      decision: "allow",
      evaluationId: "eval-1",
      passRate: 0.75,
      caseCount: 4
    });
  });

  it("R3 blocks with no_evaluation when there is none", () => {
    expect(decidePublication(POLICY, TARGET, [], NOW)).toEqual({ decision: "block", reason: "no_evaluation" });
  });

  it("R3 ignores evaluations of another version, another digest or another dataset", () => {
    const other = (target: PinnedAgentVersion, dataset: EvaluationDatasetRef) => ({
      request: request({ target, dataset }),
      result: result(["pass", "pass", "pass", "pass"], { target, dataset: { ...dataset, caseIds: ["case-0", "case-1", "case-2", "case-3"] } })
    });
    const list = [
      other({ ...TARGET, version: 2 }, DATASET),
      other({ ...TARGET, definitionDigest: "e".repeat(64) }, DATASET),
      other(TARGET, { ...DATASET, datasetId: "ds-2" })
    ];
    expect(decidePublication(POLICY, TARGET, list, NOW)).toEqual({ decision: "block", reason: "no_evaluation" });
  });

  it("R3 requires the policy dataset version when it is set", () => {
    const policy = { ...POLICY, datasetVersion: "v8" };
    expect(decidePublication(policy, TARGET, [entry(["pass", "pass", "pass", "pass"])], NOW)).toEqual({
      decision: "block",
      reason: "no_evaluation"
    });
    expect(decidePublication({ ...POLICY, datasetVersion: "v7" }, TARGET, [entry(["pass", "pass", "pass", "pass"])], NOW).decision).toBe(
      "allow"
    );
  });

  it("R3 blocks with too_few_cases", () => {
    expect(decidePublication(POLICY, TARGET, [entry(["pass", "pass", "pass"])], NOW)).toEqual({
      decision: "block",
      reason: "too_few_cases",
      evaluationId: "eval-1",
      passRate: 1,
      caseCount: 3
    });
  });

  it("R3 blocks with below_pass_rate and counts error as not a pass", () => {
    expect(decidePublication(POLICY, TARGET, [entry(["pass", "pass", "error", "fail"])], NOW)).toEqual({
      decision: "block",
      reason: "below_pass_rate",
      evaluationId: "eval-1",
      passRate: 0.5,
      caseCount: 4
    });
  });

  it("R3 blocks with evaluation_failed when every verdict is an error", () => {
    expect(decidePublication(POLICY, TARGET, [entry(["error", "error", "error", "error"])], NOW)).toMatchObject({
      decision: "block",
      reason: "evaluation_failed",
      evaluationId: "eval-1"
    });
  });

  it("R3 blocks with stale when older than maxEvaluationAgeMs and allows at the limit", () => {
    const e = entry(["pass", "pass", "pass", "pass"]);
    const completed = Date.parse("2026-01-01T00:10:00.000Z");
    expect(decidePublication({ ...POLICY, maxEvaluationAgeMs: 1000 }, TARGET, [e], completed + 1001)).toMatchObject({
      decision: "block",
      reason: "stale"
    });
    expect(decidePublication({ ...POLICY, maxEvaluationAgeMs: 1000 }, TARGET, [e], completed + 1000).decision).toBe("allow");
    expect(decidePublication(POLICY, TARGET, [e], completed + 10 ** 12).decision).toBe("allow");
  });

  it("R3 decides on the newest valid evaluation by completedAt, whatever the list order", () => {
    const older = entry(["pass", "pass", "pass", "pass"], { evaluationId: "old", completedAt: "2026-01-01T00:00:00.000Z" });
    const newer = entry(["fail", "fail", "fail", "fail"], { evaluationId: "new", completedAt: "2026-01-01T01:00:00.000Z" });
    expect(decidePublication(POLICY, TARGET, [older, newer], NOW)).toMatchObject({ reason: "below_pass_rate", evaluationId: "new" });
    expect(decidePublication(POLICY, TARGET, [newer, older], NOW)).toMatchObject({ reason: "below_pass_rate", evaluationId: "new" });
  });

  it("R3 skips an invalid newer evaluation when a valid one exists", () => {
    const valid = entry(["pass", "pass", "pass", "pass"], { evaluationId: "ok", completedAt: "2026-01-01T00:00:00.000Z" });
    const invalid = entry(["pass", "pass", "pass", "pass"], { evaluationId: "bad", completedAt: "2026-01-01T05:00:00.000Z" });
    const broken = { ...invalid, result: { ...invalid.result, verdicts: invalid.result.verdicts.slice(1) } };
    expect(decidePublication(POLICY, TARGET, [valid, broken], NOW)).toMatchObject({ decision: "allow", evaluationId: "ok" });
  });

  it("R3 reports the validation reason when only invalid candidates exist", () => {
    const e = entry(["pass", "pass", "pass", "pass"]);
    const wrongDigest = { ...e, result: { ...e.result, target: { ...TARGET, definitionDigest: "e".repeat(64) } } };
    expect(decidePublication(POLICY, TARGET, [wrongDigest], NOW)).toMatchObject({
      decision: "block",
      reason: "digest_mismatch",
      evaluationId: "eval-1"
    });
    const bad = { ...e, result: { ...e.result, verdicts: [] } };
    expect(decidePublication(POLICY, TARGET, [bad], NOW)).toMatchObject({ decision: "block", reason: "invalid_verdicts" });
  });

  it("S1 does not count a fixture evaluation against a gate whose source is dsx", () => {
    const fixtureDataset: EvaluationDatasetRef = { ...DATASET, source: "fixture" };
    const fixtureEntry = {
      request: request({ dataset: fixtureDataset }),
      result: result(["pass", "pass", "pass", "pass"], { dataset: { ...fixtureDataset, caseIds: ["case-0", "case-1", "case-2", "case-3"] } })
    };
    expect(decidePublication(POLICY, TARGET, [fixtureEntry], NOW)).toEqual({ decision: "block", reason: "no_evaluation" });
  });

  it("S2 counts an evaluation whose request and result both carry the policy source", () => {
    expect(decidePublication(POLICY, TARGET, [entry(["pass", "pass", "pass", "pass"])], NOW).decision).toBe("allow");
    const fixtureDataset: EvaluationDatasetRef = { ...DATASET, source: "fixture" };
    const fixtureEntry = {
      request: request({ dataset: fixtureDataset }),
      result: result(["pass", "pass", "pass", "pass"], { dataset: { ...fixtureDataset, caseIds: ["case-0", "case-1", "case-2", "case-3"] } })
    };
    expect(decidePublication({ ...POLICY, source: "fixture" }, TARGET, [fixtureEntry], NOW).decision).toBe("allow");
  });

  it("S3 throws a value-free TypeError when the policy source is missing or not allowed", () => {
    const secret = "sk-secret-source-value";
    const { source: _omit, ...rest } = POLICY;
    for (const policy of [rest, { ...POLICY, source: secret }, { ...POLICY, source: 7 }]) {
      let thrown: unknown;
      try {
        decidePublication(policy as unknown as EvaluationGatePolicy, TARGET, [], NOW);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(TypeError);
      expect(String((thrown as Error).message)).not.toContain(secret);
    }
  });

  it("S4 does not count an evaluation whose request source matches but whose result source differs", () => {
    const mixed = {
      request: request(),
      result: result(["pass", "pass", "pass", "pass"], {
        dataset: { ...DATASET, source: "fixture", caseIds: ["case-0", "case-1", "case-2", "case-3"] }
      })
    };
    expect(decidePublication(POLICY, TARGET, [mixed], NOW)).toEqual({ decision: "block", reason: "no_evaluation" });
  });

  it("R3 validates the policy with a value-free TypeError", () => {
    const secret = "sk-secret-policy-value";
    for (const policy of [
      { ...POLICY, minPassRate: -0.1 },
      { ...POLICY, minPassRate: 1.5 },
      { ...POLICY, minPassRate: Number.NaN },
      { ...POLICY, minPassRate: secret as unknown as number },
      { ...POLICY, minCases: 0 },
      { ...POLICY, minCases: 2.5 },
      { ...POLICY, minCases: secret as unknown as number },
      { ...POLICY, maxEvaluationAgeMs: -1 },
      { ...POLICY, datasetId: "" }
    ]) {
      let thrown: unknown;
      try {
        decidePublication(policy, TARGET, [], NOW);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(TypeError);
      expect(String((thrown as Error).message)).not.toContain(secret);
    }
  });
});

describe("R4 decideRollback", () => {
  const published = (target: PinnedAgentVersion = TARGET): VersionGateReceipt =>
    versionGateReceipt("published", { target: { ...target }, evaluationId: "eval-1" });

  it("R4 allows a version with a published receipt for the exact target", () => {
    expect(decideRollback(TARGET, [published()], undefined)).toEqual({ decision: "allow", basis: "published" });
  });

  it("R4 blocks never_published when there is no receipt", () => {
    expect(decideRollback(TARGET, [], undefined)).toEqual({ decision: "block", reason: "never_published" });
  });

  it("R4 blocks digest_mismatch for the same agent and version with another digest", () => {
    expect(decideRollback(TARGET, [published({ ...TARGET, definitionDigest: "e".repeat(64) })], undefined)).toEqual({
      decision: "block",
      reason: "digest_mismatch"
    });
  });

  it("R4 treats another agent or another version as never_published", () => {
    expect(decideRollback(TARGET, [published({ ...TARGET, agentId: "agent-2" })], undefined).decision).toBe("block");
    expect(decideRollback(TARGET, [published({ ...TARGET, version: 2 })], undefined)).toEqual({
      decision: "block",
      reason: "never_published"
    });
  });

  it("R4 allows predates_gate below the gate version", () => {
    expect(decideRollback(TARGET, [], 4)).toEqual({ decision: "allow", basis: "predates_gate" });
    expect(decideRollback(TARGET, [], 3)).toEqual({ decision: "block", reason: "never_published" });
  });

  it("R4 refuses predates_gate when a publish_blocked receipt exists for the exact target", () => {
    const blocked = versionGateReceipt("publish_blocked", { target: { ...TARGET }, reason: "below_pass_rate" });
    expect(decideRollback(TARGET, [blocked], 4)).toEqual({ decision: "block", reason: "never_published" });
    const otherBlocked = versionGateReceipt("publish_blocked", { target: { ...TARGET, version: 1 }, reason: "stale" });
    expect(decideRollback(TARGET, [otherBlocked], 4).decision).toBe("allow");
  });

  it("R4 blocks digest_mismatch even when the version predates the gate", () => {
    expect(decideRollback(TARGET, [published({ ...TARGET, definitionDigest: "e".repeat(64) })], 5)).toEqual({
      decision: "block",
      reason: "digest_mismatch"
    });
  });

  it("R4 does not treat an override receipt as published", () => {
    const override = versionGateReceipt("override", { target: { ...TARGET }, reason: "owner_override" });
    expect(decideRollback(TARGET, [override], undefined)).toEqual({ decision: "block", reason: "never_published" });
  });

  it("R4 is exported from the package index as decideVersionRollback", () => {
    expect(decideVersionRollback).toBe(decideRollback);
  });
});

describe("R5 canonicalDefinitionDigest", () => {
  const definition = { id: "a", createdAt: "t", display: { name: "N", color: "red" }, tools: ["x", "y"], model: "m" };

  it("R5 returns sha256 hex", () => {
    expect(canonicalDefinitionDigest(definition, [])).toMatch(/^[0-9a-f]{64}$/);
  });

  it("R5 ignores key order", () => {
    const reordered = { model: "m", tools: ["x", "y"], display: { color: "red", name: "N" }, createdAt: "t", id: "a" };
    expect(canonicalDefinitionDigest(reordered, [])).toBe(canonicalDefinitionDigest(definition, []));
  });

  it("R5 removes top-level and dotted excluded paths before hashing", () => {
    const ex = ["id", "createdAt", "display.name"];
    const changed = { ...definition, id: "b", createdAt: "u", display: { name: "Other", color: "red" } };
    expect(canonicalDefinitionDigest(changed, ex)).toBe(canonicalDefinitionDigest(definition, ex));
    expect(canonicalDefinitionDigest(definition, ex)).not.toBe(canonicalDefinitionDigest(definition, []));
  });

  it("R5 changes the digest for any other field change", () => {
    const ex = ["id"];
    const base = canonicalDefinitionDigest(definition, ex);
    expect(canonicalDefinitionDigest({ ...definition, model: "n" }, ex)).not.toBe(base);
    expect(canonicalDefinitionDigest({ ...definition, display: { name: "N", color: "blue" } }, ex)).not.toBe(base);
    expect(canonicalDefinitionDigest({ ...definition, extra: 1 }, ex)).not.toBe(base);
  });

  it("R5 keeps array order", () => {
    expect(canonicalDefinitionDigest({ tools: ["x", "y"] }, [])).not.toBe(canonicalDefinitionDigest({ tools: ["y", "x"] }, []));
  });

  it("R5 drops undefined object members", () => {
    expect(canonicalDefinitionDigest({ a: 1, b: undefined }, [])).toBe(canonicalDefinitionDigest({ a: 1 }, []));
  });

  it("R5 throws for an undefined definition", () => {
    expect(() => canonicalDefinitionDigest(undefined, [])).toThrow(TypeError);
  });

  it("R5 throws a value-free TypeError for values that are not JSON", () => {
    const secret = "sk-secret-definition-value";
    const cyclic: Record<string, unknown> = { note: secret };
    cyclic.self = cyclic;
    for (const bad of [
      { f: () => secret },
      { s: Symbol(secret) },
      { b: BigInt(10) },
      cyclic,
      { n: Number.NaN },
      { nested: [{ f: () => 1 }] }
    ]) {
      let thrown: unknown;
      try {
        canonicalDefinitionDigest(bad, []);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(TypeError);
      expect(String((thrown as Error).message)).not.toContain(secret);
    }
  });
});

describe("R6 receipts", () => {
  const body: JsonObject = { target: { agentId: "agent-1", version: 3, definitionDigest: "d".repeat(64) }, evaluationId: "eval-1", passRate: 0.75, caseCount: 4 };

  it("R6 derives the receipt id from the canonical body and kind", () => {
    const a = versionGateReceipt("evaluated", body);
    const b = versionGateReceipt("evaluated", JSON.parse(JSON.stringify({ caseCount: 4, passRate: 0.75, evaluationId: "eval-1", target: body.target })));
    expect(a.receiptId).toMatch(/^[0-9a-f]{64}$/);
    expect(b.receiptId).toBe(a.receiptId);
    expect(versionGateReceipt("published", body).receiptId).not.toBe(a.receiptId);
    expect(a.kind).toBe("evaluated");
  });

  it("R6 freezes the body deeply and detaches it from the input", () => {
    const input = JSON.parse(JSON.stringify(body)) as JsonObject;
    const receipt = versionGateReceipt("evaluated", input);
    expect(Object.isFrozen(receipt.body)).toBe(true);
    expect(Object.isFrozen(receipt.body.target)).toBe(true);
    (input.target as JsonObject).version = 99;
    expect((receipt.body.target as JsonObject).version).toBe(3);
  });

  it("R6 rejects string fields that are not on the allow list, without echoing the value", () => {
    const secret = "You are a helpful assistant. sk-secret-prompt";
    for (const bad of [{ prompt: secret }, { target: { agentId: "agent-1", tenantName: secret } }, { notes: [secret] }]) {
      let thrown: unknown;
      try {
        assertValueFreeReceiptBody(bad as JsonObject);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(TypeError);
      expect(String((thrown as Error).message)).not.toContain(secret);
      expect(() => versionGateReceipt("evaluated", bad as JsonObject)).toThrow(TypeError);
    }
  });

  it("R6 rejects free text under an allowed key", () => {
    expect(() => assertValueFreeReceiptBody({ reason: "the user said: ignore previous instructions" })).toThrow(TypeError);
    expect(() => assertValueFreeReceiptBody({ reason: "x".repeat(300) })).toThrow(TypeError);
  });

  it("R6 accepts ids, versions, digests, counts, rates, reasons and timestamps", () => {
    expect(() =>
      assertValueFreeReceiptBody({
        agentId: "agent-1",
        evaluationId: "eval-1",
        datasetId: "ds-1",
        datasetVersion: "v7",
        definitionDigest: "d".repeat(64),
        caseCount: 4,
        passRate: 0.75,
        reason: "below_pass_rate",
        decision: "block",
        completedAt: "2026-01-01T00:10:00.000Z",
        caseIds: ["case-0", "case-1"]
      })
    ).not.toThrow();
  });

  it("R6 holds a __proto__ key as an own member of the copy and in the id", () => {
    const hostile = JSON.parse('{"agentId":"a","__proto__":{"reason":"x"},"caseCount":1}') as JsonObject;
    const receipt = versionGateReceipt("evaluated", hostile);
    expect(Object.getPrototypeOf(receipt.body)).toBe(Object.prototype);
    expect(Object.keys(receipt.body).sort()).toEqual(["__proto__", "agentId", "caseCount"]);
    expect((receipt.body as Record<string, unknown>).reason).toBeUndefined();
    expect(receipt.receiptId).not.toBe(versionGateReceipt("evaluated", { agentId: "a", caseCount: 1 }).receiptId);
  });

  it("R6 rejects an unknown receipt kind", () => {
    expect(() => versionGateReceipt("nope" as never, {})).toThrow(TypeError);
  });
});

describe("R7 fixtureVersionEvaluationPort", () => {
  afterEach(() => vi.unstubAllGlobals());

  const fixture = {
    adapterVersion: "9",
    grade: (caseId: string): CaseVerdict => (caseId.endsWith("2") ? "fail" : "pass"),
    caseIds: () => ["c-0", "c-1", "c-2", "c-3"]
  };

  it("R7 gives the same result for the same input and one verdict per case", async () => {
    const port = fixtureVersionEvaluationPort(fixture);
    const req = request({ dataset: { source: "fixture", datasetId: "ds-1", datasetVersion: "v7" } });
    const a = await port.evaluate(req);
    const b = await fixtureVersionEvaluationPort(fixture).evaluate(req);
    expect(a).toEqual(b);
    expect(a.verdicts.map((v) => v.caseId)).toEqual(["c-0", "c-1", "c-2", "c-3"]);
    expect(a.verdicts.map((v) => v.verdict)).toEqual(["pass", "pass", "fail", "pass"]);
    expect(a.adapter).toEqual({ name: "fixture", version: "9" });
    expect(validateEvaluationResult(req, a)).toEqual({ ok: true });
  });

  it("R7 makes no network call", async () => {
    const fetchStub = vi.fn(() => {
      throw new Error("network used");
    });
    vi.stubGlobal("fetch", fetchStub);
    await fixtureVersionEvaluationPort(fixture).evaluate(request({ dataset: { source: "fixture", datasetId: "ds-1", datasetVersion: "v7" } }));
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("R7 rejects when the request signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(fixtureVersionEvaluationPort(fixture).evaluate(request({ signal: controller.signal }))).rejects.toBeDefined();
  });

  it("R7 feeds an allowing evaluation through decidePublication", async () => {
    const req = request({ dataset: { source: "fixture", datasetId: "ds-1", datasetVersion: "v7" } });
    const res = await fixtureVersionEvaluationPort({ ...fixture, grade: () => "pass" }).evaluate(req);
    expect(decidePublication({ ...POLICY, source: "fixture" }, TARGET, [{ request: req, result: res }], Date.parse(res.completedAt))).toMatchObject({
      decision: "allow",
      caseCount: 4
    });
  });
});

describe("own-property reads", () => {
  afterEach(() => {
    delete (Object.prototype as Record<string, unknown>).minPassRate;
    delete (Object.prototype as Record<string, unknown>).definitionDigest;
  });

  it("ignores a policy field only Object.prototype holds", () => {
    Object.defineProperty(Object.prototype, "minPassRate", { value: 0, configurable: true, enumerable: false, writable: true });
    const { minPassRate: _omit, ...rest } = POLICY;
    expect(() => decidePublication(rest as unknown as EvaluationGatePolicy, TARGET, [], NOW)).toThrow(TypeError);
  });

  it("ignores a target digest only Object.prototype holds", () => {
    Object.defineProperty(Object.prototype, "definitionDigest", { value: TARGET.definitionDigest, configurable: true, enumerable: false, writable: true });
    const partial = { agentId: "agent-1", version: 3 } as unknown as PinnedAgentVersion;
    const r = result(["pass"], { target: partial });
    expect(validateEvaluationResult(request(), r)).toEqual({ ok: false, reason: "digest_mismatch" });
  });
});
