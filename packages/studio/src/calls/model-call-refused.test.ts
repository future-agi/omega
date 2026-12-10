// A model call whose response the runtime refused because it shows a tool the agent denies (Core's
// DeniedToolUnavailableError, reason provider_override_prevented) was made and may be billed: Studio records it as a call
// of its step, with the refusal, so the turn counts it and its card opens. A refusal made before any call (the model
// searches on every request) records nothing.
import type { WorkflowAgentStepHookContext } from "@omega/core";
import type { StudioModelCall } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { modelCallRunOptions } from "./model-calls.js";

const MESSAGE = "Agent no-search denies web_search, but provider anthropic:claude-sonnet-4-6 searched anyway (its response shows a web search). The run stops.";
const denied = (reason: string) => Object.assign(new Error(MESSAGE), { name: "DeniedToolUnavailableError", code: "OMEGA_DENIED_TOOL_UNAVAILABLE",
  agentId: "no-search", tool: "web_search", provider: "anthropic", reason });

async function failWith(error: unknown, started: boolean, message?: string, settled = false): Promise<StudioModelCall[]> {
  const recorded: StudioModelCall[] = [];
  let clock = 1_000;
  const ctx = { runInput: { input: "Weather in Lisbon?" } } as unknown as WorkflowAgentStepHookContext;
  const options = modelCallRunOptions(ctx, { called: async (call) => { recorded.push(call); }, delta: async () => undefined }, () => clock);
  const context = { runId: "r1", turn: 0, model: "anthropic:claude-sonnet-4-6", agent: { instructions: "Answer." } };
  if (started) await options.onModelStreamEvent({ kind: "model.stream.started" } as never, context as never);
  clock = 1_250;
  await options.onModelStreamEvent({ kind: "model.stream.failed", error: message ?? { cause: error } } as never, context as never);
  if (settled) await options.onModelFailure({ ...context, startedAt: new Date(1_000).toISOString(), durationMs: 250 });
  return recorded;
}

describe("a model call whose response showed a denied tool", () => {
  it("is recorded as a call of its step, with the refusal and no usage", async () => {
    const [call, ...rest] = await failWith(denied("provider_override_prevented"), true);
    expect(rest).toEqual([]);
    expect(call).toMatchObject({ callId: "model_r1_0", model: "anthropic:claude-sonnet-4-6", turn: 0, durationMs: 250, usage: null, costUsd: null,
      toolCalls: [], refused: MESSAGE });
    expect(call!.startedAt).toBe(new Date(1_000).toISOString());
  });

  it("is recorded from the failed stream event Core sends, whose error is the refusal's message", async () => {
    const [call, ...rest] = await failWith(undefined, true, MESSAGE);
    expect(rest).toEqual([]);
    expect(call).toMatchObject({ callId: "model_r1_0", durationMs: 250, usage: null, refused: MESSAGE });
    expect(await failWith(undefined, true, "Agent no-search denies web_search, which provider anthropic cannot leave out (provider_always_searches).")).toEqual([]);
  });

  it("does not duplicate a response refusal when the runtime reports the failed request", async () => {
    const calls = await failWith(denied("provider_override_prevented"), true, undefined, true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ refused: MESSAGE });
  });

  it("records nothing from the stream alone for a refusal made before a call or for another failure", async () => {
    expect(await failWith(denied("provider_always_searches"), false)).toEqual([]);
    expect(await failWith(new Error("socket hang up"), true)).toEqual([]);
  });
});
