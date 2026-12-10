// A model call's token counts (lane L3), thinking included: a thinking model (Gemini on Vertex) reports its thoughts
// apart from its answer's tokens, and they are billed at the output rate, so the call record carries them by name.
// Then the parts it shows add up to its total, and its cost is worked out from them (the S1 live call: 46 in, 43
// out, 439 thinking, 528 in all, $0.004407 at $1.50/$9 per million; before, it read "46 in · 43 out" beside $0.0044).

import type { AgentWorkflowStreamEvent, ModelResponse, WorkflowAgentStepHookContext } from "@omega/core";
import { STUDIO_MODEL_CALL_EVENT_KIND, type StudioModelCall } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { StudioPriceBook } from "../prices/price-book.js";
import { pricedCallEvent } from "../prices/priced-event.js";
import { modelCallRunOptions, usageOf } from "./model-calls.js";

const FLASH = "vertex:gemini-3.5-flash";
const LIVE = { inputTokens: 46, outputTokens: 43, reasoningTokens: 439, totalTokens: 528 };

describe("a model call's usage", () => {
  it("carries the thinking tokens a model reports, so input + output + reasoning = total", () => {
    const usage = usageOf(LIVE)!;
    expect(usage).toEqual(LIVE);
    expect(usage.inputTokens! + usage.outputTokens! + usage.reasoningTokens!).toBe(usage.totalTokens);
  });

  it("adds thinking to a total the model left out, and names no thinking a model did not report", () => {
    expect(usageOf({ inputTokens: 10, outputTokens: 2, reasoningTokens: 5 })).toEqual({ inputTokens: 10, outputTokens: 2, reasoningTokens: 5, totalTokens: 17 });
    const plain = usageOf({ inputTokens: 10, outputTokens: 2, totalTokens: 12 })!;
    expect(plain).toEqual({ inputTokens: 10, outputTokens: 2, totalTokens: 12 });
    expect("reasoningTokens" in plain).toBe(false);
    expect(usageOf({ inputTokens: 10, outputTokens: 2, reasoningTokens: -3, totalTokens: 12 })).toEqual({ inputTokens: 10, outputTokens: 2, totalTokens: 12 });
    expect(usageOf({ reasoningTokens: 7 })).toEqual({ inputTokens: null, outputTokens: null, reasoningTokens: 7, totalTokens: null });
    expect(usageOf({})).toBeNull();
    expect(usageOf(undefined)).toBeNull();
  });

  it("a Gemini response becomes a call record whose cost is its shown parts at the model's prices", async () => {
    const recorded: StudioModelCall[] = [];
    const ctx = { runInput: { input: "Where is order A-1001?" } } as unknown as WorkflowAgentStepHookContext;
    const options = modelCallRunOptions(ctx, { called: async (call) => { recorded.push(call); }, delta: async () => undefined }, () => 0);
    const response = { content: "Order A-1001 shipped on Monday.", usage: LIVE } as unknown as ModelResponse;
    await options.onModelResponse(response, { runId: "r1", turn: 0, model: FLASH, agent: { instructions: "Answer orders." } } as never);
    const call = recorded[0]!;
    expect(call.usage).toEqual(LIVE);

    const event = { kind: STUDIO_MODEL_CALL_EVENT_KIND, metadata: { modelCall: call } } as unknown as AgentWorkflowStreamEvent;
    const priced = (pricedCallEvent(event, StudioPriceBook.forStore(":memory:")).metadata as unknown as { modelCall: StudioModelCall }).modelCall;
    const fromParts = call.usage!.inputTokens! * 1.5e-6 + (call.usage!.outputTokens! + call.usage!.reasoningTokens!) * 9e-6;
    expect(priced.costUsd).toBeCloseTo(0.004407, 12);
    expect(priced.costUsd).toBeCloseTo(fromParts, 12);
  });
});
