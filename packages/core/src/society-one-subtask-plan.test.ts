/**
 * A society plan needs `minimumSubtasks` subtasks (1 unless set). A one-subtask plan, from a planner or
 * from `createMockDecompositionProvider`, therefore runs as one lane by default. When the caller asks for
 * more (`minimumSubtasks: 2`, as `delegate_to_society` does), the plan is not used: under the default
 * `decompositionAuthority` the run substitutes its fallback lanes and reports `planSubstituted: true`,
 * and under `"fixed"` it refuses. Either way the caller is told the reason,
 * `plan had 1 subtask (<id>); a society plan needs 2 or more`.
 *
 * Zero spend: fixture providers only.
 */
import { describe, expect, it } from "vitest";

import { createMockDecompositionProvider, runSociety } from "./society-runtime.js";
import { createCapabilityScorerProvider } from "./society-default-bidder.js";
import type { ModelProvider } from "./types.js";

const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "gathers facts" },
  { id: "cy", name: "Cy", capabilities: "checks claims" },
];
const QUESTION = { id: "q", objective: "What is the capital of Australia?", role: "explore", dependsOn: [], successCriterion: "names one city" };
const CHECK = { id: "r", objective: "Check the answer against an atlas", role: "review", dependsOn: ["q"], successCriterion: "answer marked right or wrong" };

function worker(): { provider: ModelProvider; prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    provider: {
      id: "one-subtask-worker",
      supports: ["text"],
      async generate(request) {
        prompts.push(JSON.stringify(request.messages));
        return { content: "Canberra" };
      },
    },
  };
}

describe("a one-subtask society plan", () => {
  it("runs as one lane under the default minimumSubtasks", async () => {
    const { provider, prompts } = worker();
    const result = await runSociety("Answer the question", CANDIDATES, {}, {
      decompositionProvider: createMockDecompositionProvider([QUESTION]),
      workerProvider: provider, emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      assignmentPolicy: "debate",
    });

    expect(result.decompositionDiagnostics ?? []).toEqual([]);
    expect(result.dispatchedSubtasks.map((subtask) => subtask.id)).toEqual(["q"]);
    expect(result.planSubstituted).toBeUndefined();
    expect(prompts.some((prompt) => prompt.includes("capital of Australia"))).toBe(true);
  });

  it("is replaced by the fallback lanes when minimumSubtasks is 2, and the diagnostics and the result say why", async () => {
    const { provider, prompts } = worker();
    const result = await runSociety("Answer the question", CANDIDATES, {}, {
      decompositionProvider: createMockDecompositionProvider([QUESTION]),
      workerProvider: provider, emergenceProvider: createCapabilityScorerProvider(),
      minimumSubtasks: 2,
      maxPeerRounds: 0,
      assignmentPolicy: "debate",
    });

    const diagnostics = result.decompositionDiagnostics ?? [];
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["plan-too-small", "decomposition-substituted"]);
    expect(diagnostics[0]!.message).toBe("plan had 1 subtask (q); a society plan needs 2 or more");
    expect(result.planSubstituted).toBe(true);
    expect(result.status).not.toBe("completed");
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.some((prompt) => prompt.includes("capital of Australia"))).toBe(false);
  });

  it("is refused under decompositionAuthority \"fixed\" when minimumSubtasks is 2, and the error says why", async () => {
    const { provider, prompts } = worker();
    await expect(runSociety("Answer the question", CANDIDATES, {}, {
      decompositionProvider: createMockDecompositionProvider([QUESTION]),
      decompositionAuthority: "fixed",
      minimumSubtasks: 2,
      workerProvider: provider, emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
    })).rejects.toThrow("did not survive decomposition (plan-too-small: plan had 1 subtask (q); a society plan needs 2 or more)");
    expect(prompts).toEqual([]);
  });

  it("runs as given once it has two subtasks", async () => {
    const { provider, prompts } = worker();
    const result = await runSociety("Answer the question", CANDIDATES, {}, {
      decompositionProvider: createMockDecompositionProvider([QUESTION, CHECK]),
      decompositionAuthority: "fixed",
      minimumSubtasks: 2,
      workerProvider: provider, emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
    });

    expect(result.decompositionDiagnostics ?? []).toEqual([]);
    expect(prompts.some((prompt) => prompt.includes("capital of Australia"))).toBe(true);
  });
});
