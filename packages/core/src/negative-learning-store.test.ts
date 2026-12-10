import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileOmegaNegativeLearningStore,
  InMemoryOmegaNegativeLearningStore,
  isOmegaNegativeLearningEntry,
  makeNegativeLearningEntry,
  negativeLearningKey,
  negativeLearningKeyFromReceipt,
  negativeLearningRecordFromReceipt,
  OMEGA_NEGATIVE_LEARNING_STORE_VERSION,
  selectNegativeLearningEntries,
  type OmegaNegativeLearningRecordInput
} from "./negative-learning-store.js";
import {
  runOmegaSelfLearningLoop,
  type OmegaSelfLearningLoopEvaluator,
  type OmegaSelfLearningLoopReceipt
} from "./self-learning-loop.js";
import { InMemoryEvalRegistry } from "./eval-registry.js";
import { createLearningExperiencesFromEvalRunRecord } from "./learning.js";
import { weakTaskDatasetRowsFromLearningExperiences } from "./learning-dataset.js";
import type { AgentSpec } from "./types.js";
import type { OmegaHoldoutResult } from "./adaptation-promotion-gate.js";

const REJECTED: OmegaNegativeLearningRecordInput = {
  cohortFingerprint: "cohort-abc",
  baseModel: "omega-base-1",
  candidateModelId: "echo:omega-base-1:deadbeef",
  trainer: "omega-echo-trainer",
  gateDecision: "reject",
  regressionReasons: ["2 regressions exceed the 0 allowed (anti-forgetting)"],
  maxRegressions: 0,
  minNetImprovement: 1
};

describe("negativeLearningKey", () => {
  it("is deterministic and field-order independent", () => {
    const a = negativeLearningKey({ cohortFingerprint: "f1", baseModel: "m1" });
    const b = negativeLearningKey({ baseModel: "m1", cohortFingerprint: "f1" });
    expect(a).toBe(b);
  });

  it("differs across cohort or base model, and includes adaptationMode only when present", () => {
    const base = negativeLearningKey({ cohortFingerprint: "f1", baseModel: "m1" });
    expect(base).not.toBe(negativeLearningKey({ cohortFingerprint: "f2", baseModel: "m1" }));
    expect(base).not.toBe(negativeLearningKey({ cohortFingerprint: "f1", baseModel: "m2" }));
    // omitting the mode must NOT equal a key that carries a mode (the loop omits it; both sides must agree)
    expect(base).not.toBe(
      negativeLearningKey({ cohortFingerprint: "f1", baseModel: "m1", adaptationMode: "adapter/sparse" })
    );
  });

  it("rejects empty cohort fingerprint / base model", () => {
    expect(() => negativeLearningKey({ cohortFingerprint: "", baseModel: "m1" })).toThrow(/cohortFingerprint/);
    expect(() => negativeLearningKey({ cohortFingerprint: "f1", baseModel: "  " })).toThrow(/baseModel/);
  });
});

describe("InMemoryOmegaNegativeLearningStore", () => {
  it("records a rejected candidate -> shouldSkip(sameKey)=true, different key=false", async () => {
    const store = new InMemoryOmegaNegativeLearningStore();
    const entry = await store.record(REJECTED);
    const sameKey = negativeLearningKey({ cohortFingerprint: "cohort-abc", baseModel: "omega-base-1" });
    const otherKey = negativeLearningKey({ cohortFingerprint: "cohort-xyz", baseModel: "omega-base-1" });

    expect(entry.key).toBe(sameKey);
    expect(entry.gateDecision).toBe("reject");
    expect(await store.has(sameKey)).toBe(true);
    expect(await store.has(otherKey)).toBe(false);

    // shouldSkip accepts both a raw key and key-inputs
    expect(await store.shouldSkip(sameKey)).toBe(true);
    expect(await store.shouldSkip({ cohortFingerprint: "cohort-abc", baseModel: "omega-base-1" })).toBe(true);
    expect(await store.shouldSkip({ cohortFingerprint: "cohort-xyz", baseModel: "omega-base-1" })).toBe(false);
    // new evidence -> new cohort fingerprint -> retry is ALLOWED
    expect(await store.shouldSkip({ cohortFingerprint: "cohort-abc-v2", baseModel: "omega-base-1" })).toBe(false);
  });

  it("is append-only — identical attempts archived twice are two distinct entries", async () => {
    const store = new InMemoryOmegaNegativeLearningStore();
    const first = await store.record(REJECTED);
    const second = await store.record(REJECTED);
    expect(first.entryId).not.toBe(second.entryId);
    expect(first.key).toBe(second.key);
    const listed = await store.list({ key: first.key });
    expect(listed).toHaveLength(2);
  });

  it("filters by cohort / base model / adaptation mode and caps via limit", async () => {
    const store = new InMemoryOmegaNegativeLearningStore();
    await store.record({ ...REJECTED, recordedAt: "2026-01-01T00:00:00.000Z" });
    await store.record({
      cohortFingerprint: "cohort-2",
      baseModel: "omega-base-2",
      adaptationMode: "adapter/sparse",
      gateDecision: "reject",
      recordedAt: "2026-01-02T00:00:00.000Z"
    });

    expect(await store.list({ baseModel: "omega-base-2" })).toHaveLength(1);
    expect(await store.list({ adaptationMode: "adapter/sparse" })).toHaveLength(1);
    expect(await store.list({ cohortFingerprint: "cohort-abc" })).toHaveLength(1);

    const limited = await store.list({ limit: 1 });
    expect(limited).toHaveLength(1);
    // most-recent first
    expect(limited[0]!.baseModel).toBe("omega-base-2");
  });
});

describe("FileOmegaNegativeLearningStore", () => {
  it("is missing-file tolerant and durable across reopen", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-neg-learn-"));
    const filePath = path.join(dir, "nested", "negative-learning.json");
    try {
      const store = new FileOmegaNegativeLearningStore(filePath);
      // missing file is tolerated, not an error
      expect(await store.list()).toEqual([]);
      expect(await store.has(negativeLearningKey({ cohortFingerprint: "cohort-abc", baseModel: "omega-base-1" }))).toBe(
        false
      );

      const entry = await store.record(REJECTED);

      // reopen a fresh store on the same path -> the entry survives
      const reopened = new FileOmegaNegativeLearningStore(filePath);
      const listed = await reopened.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]!.entryId).toBe(entry.entryId);
      expect(listed[0]!.key).toBe(entry.key);
      expect(await reopened.shouldSkip({ cohortFingerprint: "cohort-abc", baseModel: "omega-base-1" })).toBe(true);

      // append survives + appends, not overwrites
      await reopened.record({ ...REJECTED, recordedAt: "2026-02-02T00:00:00.000Z" });
      const third = new FileOmegaNegativeLearningStore(filePath);
      expect(await third.list()).toHaveLength(2);

      // on-disk payload is the versioned, atomic shape
      const onDisk = JSON.parse(await readFile(filePath, "utf8")) as { version: number; entries: unknown[] };
      expect(onDisk.version).toBe(OMEGA_NEGATIVE_LEARNING_STORE_VERSION);
      expect(onDisk.entries).toHaveLength(2);
      expect(onDisk.entries.every(isOmegaNegativeLearningEntry)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("negativeLearningKeyFromReceipt (loop integration — the e2e skip)", () => {
  const AGENT: AgentSpec = {
    id: "support-agent",
    name: "Support Agent",
    instructions: "Answer policy questions with citations.",
    model: "omega-base-1"
  };
  const AT = "2026-06-02T00:00:00.000Z";
  const BASE_MODEL = "omega-base-1";

  // Build realistic weak-task rows via the REAL registry + eval->experience emitter (no casts).
  async function weakRows(failedCount: number) {
    const registry = new InMemoryEvalRegistry();
    const failedCases = Array.from({ length: failedCount }, (_, index) => {
      const n = index + 1;
      const id = `missing-citation-${n}`;
      return {
        id,
        input: `Answer policy question ${n} with a cited source.`,
        passed: false,
        score: 0.2,
        runId: `run_weak_${n}`,
        traceId: `trace_weak_${n}`,
        output: {
          id: `run_weak_${n}`,
          agentId: AGENT.id,
          sessionId: `eval-support-regression-${id}`,
          content: `The policy allows it (case ${n}).`,
          messages: [],
          toolResults: [],
          learningItems: [],
          memoriesWritten: [],
          traceId: `trace_weak_${n}`
        },
        judgeSpecs: [{ kind: "output.contains", params: { text: "Source:" } }],
        judgeResults: [
          {
            id: "citation-required",
            kind: "output.contains",
            passed: false,
            score: 0,
            weight: 1,
            required: true,
            reason: "Output contained 0/1 expected text fragment(s)."
          }
        ],
        traceEvents: [],
        tags: ["citation"]
      };
    });
    const suite = { id: "support-regression", cases: failedCases.map((c) => ({ id: c.id, input: c.input })) };
    const run = await registry.recordRun({
      suite,
      agent: AGENT,
      result: { id: suite.id, passed: false, score: 0.2, passedCases: 0, failedCases: failedCount, caseResults: failedCases }
    });
    const experiences = createLearningExperiencesFromEvalRunRecord(run, { includePassedCases: false });
    return weakTaskDatasetRowsFromLearningExperiences(experiences, { createdAt: AT });
  }

  // An evaluator that REGRESSES the candidate so the gate rejects -> the loop emits a rejected receipt.
  const regressingEvaluator: OmegaSelfLearningLoopEvaluator = (rows, modelId) => {
    const out: Record<string, OmegaHoldoutResult> = {};
    for (const row of rows) {
      // baseline (base model) passes everything; the candidate fails everything -> regression.
      out[row.rowId] = { passed: modelId === BASE_MODEL };
    }
    return out;
  };

  // The weak-task rows are persisted artifacts; a "next loop over the same evidence" runs over the
  // SAME rows (not re-derived ones), so the cohort fingerprint — a pure function of rows+policy —
  // reproduces. Accepting the rows makes the determinism explicit + self-contained.
  async function rejectedReceipt(
    rows: Awaited<ReturnType<typeof weakRows>>
  ): Promise<OmegaSelfLearningLoopReceipt> {
    return runOmegaSelfLearningLoop({
      rows,
      baseModel: BASE_MODEL,
      deps: { evaluate: regressingEvaluator },
      holdoutRatio: 0.25,
      at: AT,
      policy: { minRowsPerCapability: 2, minTotalRows: 3 }
    });
  }

  it("a rejected loop run is archived, and the NEXT loop's prospective key skips it", async () => {
    const rows = await weakRows(8);
    const receipt = await rejectedReceipt(rows);
    expect(receipt.outcome).toBe("rejected");
    expect(receipt.decision).toBe("reject");

    const store = new InMemoryOmegaNegativeLearningStore();
    await store.record(negativeLearningRecordFromReceipt(receipt));

    // Self-contained proof that a re-run over the SAME persisted rows reproduces the cohort
    // fingerprint (the stable part of the key) -> the "next loop" really computes the same key.
    const nextReceipt = await rejectedReceipt(rows);
    expect(nextReceipt.provenance.cohortFingerprint).toBe(receipt.provenance.cohortFingerprint);

    // The next loop computes its prospective key from the SAME cohort fingerprint + base model
    // (known BEFORE training) and must skip the known-bad update.
    const prospectiveKey = negativeLearningKey({
      cohortFingerprint: nextReceipt.provenance.cohortFingerprint,
      baseModel: nextReceipt.baseModel
    });
    expect(await store.shouldSkip(prospectiveKey)).toBe(true);
    expect(
      await store.shouldSkip({
        cohortFingerprint: receipt.provenance.cohortFingerprint,
        baseModel: receipt.baseModel
      })
    ).toBe(true);
  });

  it("the receipt-derived key EQUALS the prospectively-built key (one shared builder)", async () => {
    const receipt = await rejectedReceipt(await weakRows(8));
    const fromReceipt = negativeLearningKeyFromReceipt(receipt);
    const prospective = negativeLearningKey({
      cohortFingerprint: receipt.provenance.cohortFingerprint,
      baseModel: receipt.baseModel
    });
    expect(fromReceipt).toBe(prospective);

    // and the STORED entry's key (via makeNegativeLearningEntry) matches too
    const entry = makeNegativeLearningEntry(negativeLearningRecordFromReceipt(receipt), 0);
    expect(entry.key).toBe(fromReceipt);
    expect(entry.candidateModelId).toBe(receipt.candidateModelId);
    expect(entry.regressionReasons.length).toBeGreaterThan(0);
  });

  it("is deterministic — the same receipt always yields the same key", async () => {
    const receipt = await rejectedReceipt(await weakRows(8));
    expect(negativeLearningKeyFromReceipt(receipt)).toBe(negativeLearningKeyFromReceipt(receipt));
  });
});

describe("selectNegativeLearningEntries", () => {
  it("limit=0 returns empty", () => {
    const entry = makeNegativeLearningEntry(REJECTED, 0);
    expect(selectNegativeLearningEntries([entry], { limit: 0 })).toEqual([]);
  });
});
