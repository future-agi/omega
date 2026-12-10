import { describe, expect, it, vi } from "vitest";
import type { WorkflowAgentRunOptions, WorkflowAgentStepHookContext } from "@omega/core";
import { modelCallRunOptions } from "./model-calls.js";

// Core sends one model.stream.started per HTTP attempt of a call. A response ends the call, so the next call in the
// same turn is timed from its own start, never from the first call's.
const SPEC = "futureagi:openai/gpt-4o-mini";
const agent = { id: "timing", name: "Timing", instructions: "", model: SPEC, memory: false as const };

describe("model call timing across responses in one turn", () => {
  function fixture() {
    let clock = 1000;
    const called = vi.fn(async () => undefined);
    const options = modelCallRunOptions({ runInput: { input: "hello" } } as WorkflowAgentStepHookContext, { called, delta: async () => undefined }, () => clock);
    const context = { runId: "run-timing", turn: 1, model: SPEC, agent } as Parameters<NonNullable<WorkflowAgentRunOptions["onModelResponse"]>>[1];
    return { called, options, context, setClock: (value: number) => { clock = value; } };
  }
  it("a subsequent response in the same turn starts a new timing interval", async () => {
    const f = fixture();
    await f.options.onModelStreamEvent({ kind: "model.stream.started" }, f.context);
    f.setClock(1100);
    await f.options.onModelResponse({ content: "first" }, f.context);
    f.setClock(2000);
    await f.options.onModelStreamEvent({ kind: "model.stream.started" }, f.context);
    f.setClock(2200);
    await f.options.onModelResponse({ content: "second" }, f.context);
    expect(f.called).toHaveBeenLastCalledWith(expect.objectContaining({ startedAt: new Date(2000).toISOString(), durationMs: 200 }));
  });
});
