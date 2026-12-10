// A model call's record copies where the reasoning effort came from (effortSource) and the settings it replaced
// (effortOverrides), and drops an overrides list that is not made of { source, effort } strings.
import type { ModelResponse, WorkflowAgentStepHookContext } from "@omega/core";
import type { StudioModelCall } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { modelCallRunOptions } from "./model-calls.js";

const APPLIED = { provider: "openai", betas: [], contextManagement: [], serverTools: [], reasoningSummary: "auto", effort: "high", optedOut: [] };

async function record(appliedDefaults: object): Promise<StudioModelCall> {
  const recorded: StudioModelCall[] = [];
  const ctx = { runInput: { input: "Weather in Lisbon?" } } as unknown as WorkflowAgentStepHookContext;
  const options = modelCallRunOptions(ctx, { called: async (call) => { recorded.push(call); }, delta: async () => undefined }, () => 0);
  await options.onModelResponse({ content: "Sunny." } as ModelResponse, { runId: "r1", turn: 0, model: "openai:o4-mini", agent: { instructions: "Answer." }, appliedDefaults } as never);
  return recorded[0]!;
}

describe("a model call's effort source", () => {
  it("copies effortSource and effortOverrides", async () => {
    const applied = { ...APPLIED, effortSource: "run", effortOverrides: [{ source: "agent", effort: "medium" }, { source: "provider", effort: "low" }] };
    expect((await record(applied)).appliedDefaults).toEqual(applied);
  });

  it("drops an overrides list that is malformed", async () => {
    const call = await record({ ...APPLIED, effortSource: "run", effortOverrides: [{ source: "agent", effort: 3 }] });
    expect(call.appliedDefaults).toEqual({ ...APPLIED, effortSource: "run" });
  });
});
