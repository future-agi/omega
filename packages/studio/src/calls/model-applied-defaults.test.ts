// A model call's record carries the provider defaults its request applied (from the runtime's response context) and,
// on the local content lane, the reasoning summary the provider returned (response.metadata.reasoningSummary).
import type { ModelResponse, WorkflowAgentStepHookContext } from "@omega/core";
import type { StudioModelCall } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { modelCallRunOptions } from "./model-calls.js";

const APPLIED = { provider: "openai", betas: [], contextManagement: [], serverTools: [], reasoningSummary: "auto", serviceTier: "priority", optedOut: [] };

async function record(response: object, context: object): Promise<StudioModelCall> {
  const recorded: StudioModelCall[] = [];
  const ctx = { runInput: { input: "Weather in Lisbon?" } } as unknown as WorkflowAgentStepHookContext;
  const options = modelCallRunOptions(ctx, { called: async (call) => { recorded.push(call); }, delta: async () => undefined }, () => 0);
  await options.onModelResponse(response as ModelResponse, { runId: "r1", turn: 0, model: "openai:o4-mini", agent: { instructions: "Answer." }, ...context } as never);
  return recorded[0]!;
}

describe("a model call's provider defaults and reasoning summary", () => {
  it("records appliedDefaults and the reasoning summary text", async () => {
    const call = await record({ content: "Sunny.", metadata: { reasoningSummary: "The user asked about Lisbon." } }, { appliedDefaults: APPLIED });
    expect(call.appliedDefaults).toEqual(APPLIED);
    expect(call.content?.reasoningSummary).toBe("The user asked about Lisbon.");
  });

  it("records how to turn each default off and the reasoning effort", async () => {
    const applied = { ...APPLIED, effort: "low", optOut: { reasoningSummary: "reasoningSummary: false", serviceTier: "serviceTier: false" } };
    const call = await record({ content: "Sunny." }, { appliedDefaults: applied });
    expect(call.appliedDefaults).toEqual(applied);
  });

  it("drops an optOut that is not a map of strings", async () => {
    const call = await record({ content: "Sunny." }, { appliedDefaults: { ...APPLIED, optOut: { serviceTier: 1 } } });
    expect(call.appliedDefaults).toEqual(APPLIED);
  });

  it("records neither when the call had none", async () => {
    const call = await record({ content: "Sunny." }, {});
    expect(Object.hasOwn(call, "appliedDefaults")).toBe(false);
    expect(Object.hasOwn(call.content ?? {}, "reasoningSummary")).toBe(false);
  });

  it("records the reasoning summary a stream sent when the response carries none", async () => {
    const recorded: StudioModelCall[] = [];
    const ctx = { runInput: { input: "Weather in Lisbon?" } } as unknown as WorkflowAgentStepHookContext;
    const options = modelCallRunOptions(ctx, { called: async (call) => { recorded.push(call); }, delta: async () => undefined }, () => 0);
    const context = { runId: "r1", turn: 0, model: "openai:o4-mini", agent: { instructions: "Answer." } };
    await options.onModelStreamEvent({ kind: "model.stream.reasoning", content: "The user asked ", metadata: { source: "openai.responses.reasoning_summary" } } as never, context as never);
    await options.onModelStreamEvent({ kind: "model.stream.reasoning", content: "about Lisbon.", metadata: { source: "openai.responses.reasoning_summary" } } as never, context as never);
    await options.onModelStreamEvent({ kind: "model.stream.reasoning", content: "Raw thinking.", metadata: { source: "anthropic.messages.thinking" } } as never, context as never);
    await options.onModelResponse({ content: "Sunny." } as ModelResponse, context as never);
    expect(recorded[0]!.content?.reasoningSummary).toBe("The user asked about Lisbon.");
  });

  it("keeps the parts of a streamed reasoning summary apart, as a finished response does", async () => {
    const recorded: StudioModelCall[] = [];
    const ctx = { runInput: { input: "Weather in Lisbon?" } } as unknown as WorkflowAgentStepHookContext;
    const options = modelCallRunOptions(ctx, { called: async (call) => { recorded.push(call); }, delta: async () => undefined }, () => 0);
    const context = { runId: "r1", turn: 0, model: "openai:o4-mini", agent: { instructions: "Answer." } };
    for (const [outputIndex, summaryIndex, content] of [[0, 0, "**Planning"], [0, 0, " the route**"], [0, 1, "**Timing**"], [2, 0, "**Checking**"]] as const) {
      await options.onModelStreamEvent({ kind: "model.stream.reasoning", content, metadata: { source: "openai.responses.reasoning_summary", outputIndex, summaryIndex } } as never, context as never);
    }
    await options.onModelResponse({ content: "Sunny." } as ModelResponse, context as never);
    expect(recorded[0]!.content?.reasoningSummary).toBe("**Planning the route**\n\n**Timing**\n\n**Checking**");
  });
});
