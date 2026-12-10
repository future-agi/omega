import { describe, expect, it } from "vitest";
import type { WorkflowAgentStepHookContext } from "@omega/core";
import type { StudioModelCall } from "@omega/studio-protocol";
import { modelCallRunOptions } from "./model-calls.js";

// Core sends one model.stream.started per HTTP attempt / header receipt for the same call.
// Latency must run from the first send of the call, and a completed call must not leak its
// start time into the next call of the same turn.
const ctx = () => ({ workflowRunId: "execution-a", workflow: { id: "workflow" }, traceId: "trace",
  node: { id: "draft", kind: "agent" }, runInput: { input: "prompt" } }) as unknown as WorkflowAgentStepHookContext;
const context = (turn = 0) => ({ runId: "runtime-a", turn, model: "demo", agent: { instructions: "instructions" } });

function fixture() {
  let clock = 0;
  const called: StudioModelCall[] = [];
  const hooks = modelCallRunOptions(ctx(), { called: async (call) => { called.push(call); }, delta: async () => {} }, () => clock);
  const at = (ms: number) => { clock = ms; };
  const started = async () => hooks.onModelStreamEvent({ kind: "model.stream.started" } as never, context() as never);
  const answered = async () => hooks.onModelResponse({ content: "answer" } as never, context() as never);
  return { called, at, started, answered };
}

describe("model call timing keeps the first send of a call", () => {
  it("does not reset the send time on a later started notification of the same call", async () => {
    const f = fixture();
    f.at(1_000); await f.started();
    f.at(4_000); await f.started();
    f.at(7_500); await f.answered();
    expect(f.called).toHaveLength(1);
    expect(f.called[0]).toMatchObject({ startedAt: new Date(1_000).toISOString(), durationMs: 6_500 });
  });

  it("starts the next call in the same turn afresh after a completed call", async () => {
    const f = fixture();
    f.at(1_000); await f.started();
    f.at(2_000); await f.answered();
    f.at(10_000); await f.started();
    f.at(10_250); await f.answered();
    expect(f.called).toHaveLength(2);
    expect(f.called[1]).toMatchObject({ startedAt: new Date(10_000).toISOString(), durationMs: 250 });
  });
});
