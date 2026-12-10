import { describe, expect, it } from "vitest";
import {
  EchoOmegaTrainer,
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  buildSkillAdapter,
  composeSkillAdapters,
  createEchoAdapterTrainer,
  defineSkillAdapterSpec,
  runOmegaSelfLearningLoop,
  type OmegaAdapterLoadablePort,
  type OmegaAdapterTarget,
  type OmegaComposedModel,
  type OmegaHoldoutResult,
  type OmegaSelfLearningLoopEvaluator,
  type OmegaTrainedSkillAdapter,
  type OmegaWeakTaskDatasetRow
} from "./index.js";

const target: OmegaAdapterTarget = { method: "lora", targetModules: ["q_proj", "v_proj"], layerRange: { start: 8, end: 16 }, rank: 8 };
const spec = (skill = "refactor", base = "base-x") =>
  defineSkillAdapterSpec(skill, base, target, "cohort://refactor.jsonl", "ds-fp-1");

describe("omega-skill-adapter/v0 — layer/module-targeted skill specialization", () => {
  it("binds a skill to SPECIFIC weight modules + layers (the 'region')", () => {
    const s = spec();
    expect(s.target.targetModules).toEqual(["q_proj", "v_proj"]);
    expect(s.target.layerRange).toEqual({ start: 8, end: 16 });
    expect(s.status).toBe("specified");
  });

  it("FAIL-CLOSED: no target modules ⇒ blocked (which weights to specialize is required)", async () => {
    const bad = defineSkillAdapterSpec("x", "base-x", { method: "lora", targetModules: [] }, "d", "f");
    const r = await buildSkillAdapter({ spec: bad, dataset: [{}] });
    expect(r.ok).toBe(false);
    expect(r.blockedReason).toMatch(/target modules/);
  });

  it("FAIL-CLOSED: no training data ⇒ blocked (nothing to learn from)", async () => {
    const r = await buildSkillAdapter({ spec: spec(), dataset: [] });
    expect(r.ok).toBe(false);
    expect(r.blockedReason).toMatch(/no training data/);
  });

  it("trains via the injected (Echo) trainer and carries a ROLLBACK ref — reversible by construction", async () => {
    const r = await buildSkillAdapter({ spec: spec(), dataset: [{ in: "a" }, { in: "b" }] });
    expect(r.ok).toBe(true);
    expect(r.adapter?.weightsRef).toMatch(/^echo-adapter:\/\/refactor\//);
    expect(r.adapter?.rollbackRef).toBe("restore-base://base-x");
    expect(r.adapter?.spec.status).toBe("trained"); // NOT promoted without a gate
  });

  it("is NOT promoted without an explicit discernment gate; promoted only when the gate says so", async () => {
    const notPromoted = await buildSkillAdapter({ spec: spec(), dataset: [{}] });
    expect(notPromoted.adapter?.spec.status).toBe("trained");

    const promoted = await buildSkillAdapter({ spec: spec(), dataset: [{}], promoteIf: () => true });
    expect(promoted.adapter?.spec.status).toBe("promoted");
  });

  it("the Echo trainer is deterministic (same skill+target+dataset ⇒ same weightsRef)", async () => {
    const t = createEchoAdapterTrainer();
    const a = await t.train(spec(), [{ x: 1 }]);
    const b = await t.train(spec(), [{ x: 1 }]);
    expect(a.weightsRef).toBe(b.weightsRef);
  });
});

describe("omega-skill-adapter/v0 — composition activates only the right, promoted regions", () => {
  const promote = async (skill: string, base = "base-x"): Promise<OmegaTrainedSkillAdapter> =>
    (await buildSkillAdapter({ spec: spec(skill, base), dataset: [{}], promoteIf: () => true })).adapter!;
  const trainedOnly = async (skill: string): Promise<OmegaTrainedSkillAdapter> =>
    (await buildSkillAdapter({ spec: spec(skill), dataset: [{}] })).adapter!;

  it("composes ONLY promoted adapters on the same base; deterministic order + stable spec id", async () => {
    const refactor = await promote("refactor");
    const search = await promote("search");
    const composed = composeSkillAdapters("base-x", [search, refactor]); // intentionally out of order
    expect(composed.activeAdapters.map((a) => a.skillName)).toEqual(["refactor", "search"]); // sorted/deterministic
    expect(composed.modelSpecId).toMatch(/^base-x\+/);
    // stable: recomposing the same set yields the same id
    expect(composeSkillAdapters("base-x", [refactor, search]).modelSpecId).toBe(composed.modelSpecId);
  });

  it("FAIL-CLOSED: a merely-trained (un-promoted) adapter is NOT loaded", async () => {
    const trained = await trainedOnly("risky");
    expect(composeSkillAdapters("base-x", [trained]).activeAdapters).toEqual([]);
  });

  it("FAIL-CLOSED: a promoted adapter for a DIFFERENT base model is NOT loaded", async () => {
    const otherBase = await promote("refactor", "base-y");
    expect(composeSkillAdapters("base-x", [otherBase]).activeAdapters).toEqual([]);
  });
});

describe("omega-skill-adapter/v0 — promoted adapters change provider execution", () => {
  type ActiveAdapter = OmegaComposedModel["activeAdapters"][number];

  function adapterExecutionBias(adapter: ActiveAdapter): number {
    return (
      adapter.skillName.length +
      adapter.weightsRef.length +
      adapter.target.targetModules.length * 100 +
      (adapter.target.rank ?? 0) +
      (adapter.target.alpha ?? 0)
    );
  }

  function composedExecutionBias(composed: OmegaComposedModel): number {
    return composed.activeAdapters.reduce((sum, adapter) => sum + adapterExecutionBias(adapter), 0);
  }

  class AdapterBiasedScoringProvider implements OmegaAdapterLoadablePort {
    private loadedBias = 0;

    loadAdapters(composed: OmegaComposedModel): void {
      this.loadedBias = composedExecutionBias(composed);
    }

    score(prompt: string): number {
      return prompt.length * 10 + this.loadedBias;
    }
  }

  it("self-learning promotion loads composed adapters into a provider and changes subsequent scoring execution", async () => {
    const at = "2026-06-02T00:00:00.000Z";
    const baseModel = "omega-loadable-base";
    const rows: OmegaWeakTaskDatasetRow[] = Array.from({ length: 50 }, (_, i) => {
      const n = i + 1;
      return {
        protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
        rowId: `loadable-${n}`,
        fingerprint: `loadable-${n}-fp`,
        createdAt: at,
        capability: "reasoning.multi-step",
        judgeKind: "correctness",
        taskInput: `Problem ${n}`,
        correction: `Solution ${n}`,
        failedJudge: { kind: "correctness", reason: "wrong" },
        evidenceRefs: [`eval:loadable-${n}`],
        sourceExperienceId: `exp-loadable-${n}`
      };
    });
    const evaluate: OmegaSelfLearningLoopEvaluator = (holdoutRows, modelId) => {
      const isCandidate = modelId !== baseModel;
      const results: Record<string, OmegaHoldoutResult> = {};
      for (const row of holdoutRows) {
        results[row.rowId] = { passed: isCandidate, score: isCandidate ? 1 : 0 };
      }
      return results;
    };
    const provider = new AdapterBiasedScoringProvider();
    const prompt = "score this held-out reasoning task";
    const beforeLoad = provider.score(prompt);

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: {
        trainer: new EchoOmegaTrainer({ at }),
        evaluate,
        adapterLoadableProvider: provider
      },
      policy: { minRowsPerCapability: 2, minTotalRows: 10 },
      holdoutRatio: 0.2,
      at,
      dispatchByAdaptationMode: true
    });

    expect(receipt.outcome).toBe("promoted");
    expect(receipt.selectedAdaptationMode).toBe("adapter/sparse");
    expect(receipt.skillAdapter?.status).toBe("promoted");
    expect(receipt.skillAdapter?.weightsRef).toBeDefined();

    const loadedAdapter: ActiveAdapter = {
      skillName: receipt.skillAdapter!.skillName,
      weightsRef: receipt.skillAdapter!.weightsRef!,
      target: receipt.skillAdapter!.target
    };
    const expectedBias = adapterExecutionBias(loadedAdapter);
    const afterLoad = provider.score(prompt);

    expect(afterLoad).toBe(beforeLoad + expectedBias);
    expect(afterLoad).toBeGreaterThan(beforeLoad);
  });
});
