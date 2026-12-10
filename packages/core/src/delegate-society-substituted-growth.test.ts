/**
 * What a substituted plan costs in `delegate_to_society` (lead ruling 229 (2), the re-verify's P9).
 *
 * A society whose planner returned no usable plan runs the runtime's fallback lanes and is `partial`, never
 * `completed`. The tree treats a root that did not succeed like any other: with depth left it grows one helper
 * society, which plans again and runs its own lanes. The CHANGELOG and the changeset document that cost
 * ("more planner and member calls; set the depth to 0"); these counts pin it, so it cannot drift silently.
 *
 * Zero spend: a scripted planner that never returns a plan, and a scripted executor.
 */
import { describe, expect, it } from "vitest";

import {
  createDelegateSocietyTool,
  type JsonObject,
  type ModelProvider,
  type ToolExecutionContext
} from "./index.js";

async function delegateWithUnusablePlanner(defaultDepth?: number): Promise<{
  readonly plannerCalls: number;
  readonly executorCalls: number;
  readonly answer: JsonObject;
}> {
  let plannerCalls = 0;
  let executorCalls = 0;
  const vague: ModelProvider = {
    id: "vague-planner",
    supports: ["text"],
    billing: "free",
    async generate() { plannerCalls += 1; return { content: "Just look into it." }; }
  };
  const tool = createDelegateSocietyTool({
    workerProvider: { id: "worker", supports: ["text"], billing: "free", async generate() { return { content: "Noted." }; } },
    decompositionProvider: vague,
    workerExecutor: async ({ subtaskId }) => { executorCalls += 1; return `listed ${subtaskId}`; },
    maxPeerRounds: 0,
    approval: { mode: "never" },
    ...(defaultDepth !== undefined ? { defaultDepth } : {})
  });
  const answer = await tool.execute!({ task: "Compare the plan tiers" } as JsonObject, {} as ToolExecutionContext) as JsonObject;
  return { plannerCalls, executorCalls, answer };
}

describe("delegate_to_society on a substituted root", () => {
  it("at the default depth grows one helper society: 2 planner calls and 4 executor calls", async () => {
    const { plannerCalls, executorCalls, answer } = await delegateWithUnusablePlanner();
    expect({ plannerCalls, executorCalls, ok: answer["ok"] }).toEqual({ plannerCalls: 2, executorCalls: 4, ok: false });
    expect(answer["planSubstituted"]).toBe(true);
    expect(answer["substitutedSocietyIds"]).toHaveLength(2);
  });

  it("with defaultDepth 0 grows nothing: 1 planner call and 2 executor calls", async () => {
    const { plannerCalls, executorCalls, answer } = await delegateWithUnusablePlanner(0);
    expect({ plannerCalls, executorCalls }).toEqual({ plannerCalls: 1, executorCalls: 2 });
    expect(answer["planSubstituted"]).toBe(true);
    expect(answer["substitutedSocietyIds"]).toHaveLength(1);
  });
});
