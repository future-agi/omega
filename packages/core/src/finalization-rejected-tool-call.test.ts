import { describe, expect, it } from "vitest";

import { defineTool, ToolRegistry } from "./tools.js";
import { modelResponseFinishReason, modelResponseRejectedToolCall } from "./model-finish-reason.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

/**
 * GATE-EE-001, the SAFETY NET half.
 *
 * The required final-response turn is a run's last chance to write an answer. It is sent with
 * `toolChoice: "none"`, and Vertex honours that by stripping the tool declarations from the prompt entirely
 * (measured on the wire: 29 prompt tokens with 12 declarations attached). The model nonetheless attempted a
 * call — the transcript it was given still ORDERED one — and the provider answered
 * `finishReason: "MALFORMED_FUNCTION_CALL"` with 41-169 billed output tokens and NO parts at all.
 *
 * The runtime read that as "the model returned no user-visible content" and failed the run. Three
 * interactive runs died that way, and the lane that saw them could not tell what had happened because the
 * provider's own word never reached the error. Two things must be true now: the failure SAYS what the
 * provider said, and a rejected call on the finalization turn gets the same one-retry denial recovery the
 * runtime already runs when a provider emits the call instead of swallowing it.
 */
class RejectingFinalizationProvider implements ModelProvider {
  readonly id = "rejecting-finalization-model";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];

  constructor(private readonly relentless = false) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    // Turn 0: a real tool call, so the run reaches its turn cap with tool work done.
    if (this.requests.length === 1) {
      return { content: "Checking.", toolCalls: [{ id: "lookup-1", name: "lookup_once", arguments: {} }] };
    }
    // Every finalization turn after that: the provider REJECTS a call the model tried to make and returns
    // nothing. Not silence — a stated protocol failure with billed output tokens.
    if (this.relentless || this.requests.length === 2) {
      return {
        content: "",
        usage: { inputTokens: 100, outputTokens: 169, totalTokens: 269 },
        raw: { provider: "test", finishReason: "MALFORMED_FUNCTION_CALL" }
      };
    }
    return { content: "The result is ready.", raw: { provider: "test", finishReason: "STOP" } };
  }
}

function runtimeFor(provider: ModelProvider): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(defineTool({
      name: "lookup_once",
      description: "Look up the result.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => ({ result: "ready" })
    })),
    maxTurns: 1
  });
}

const agent = {
  id: "rejected-finalization-agent",
  name: "Rejected finalization agent",
  instructions: "Use the tool and answer.",
  model: "rejecting-finalization-model",
  tools: ["lookup_once"],
  sandbox: { mode: "none" as const }
};

describe("a provider that REJECTS the model's call on the final-response turn", () => {
  it("recovers with one denial retry and the run writes its answer", async () => {
    const provider = new RejectingFinalizationProvider();
    const result = await runtimeFor(provider).run(agent, {
      input: "What is the result?",
      sessionId: "rejected-finalization-session"
    });

    expect(result.content).toBe("The result is ready.");
    // Turn 0, the rejected finalization, and exactly ONE more finalization turn. Never a third.
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests.slice(1).map((request) => request.toolChoice)).toEqual(["none", "none"]);
    // The retry carries the denial, so the model is told to ignore the order it was obeying.
    const retry = provider.requests[2]!;
    expect(JSON.stringify(retry.messages)).toContain("Tool call rejected");
    // …and it asks for NO thinking. `finalizationSuppressThinking` is cleared at the top of every turn, so
    // a retry that does not set it again competes with native reasoning for the one output allowance it has
    // to write the answer inside — the failure this whole lane is about, on the last turn that can fix it.
    expect(retry.reasoningEffort).toBe("");
  });

  it("fails with the PROVIDER'S OWN reason when the rejection repeats, and never loops", async () => {
    const provider = new RejectingFinalizationProvider(true);
    await expect(runtimeFor(provider).run(agent, {
      input: "What is the result?",
      sessionId: "relentless-rejected-session"
    })).rejects.toMatchObject({
      code: "OMEGA_FINAL_RESPONSE_REQUIRED",
      reason: "empty_response",
      providerFinishReason: "MALFORMED_FUNCTION_CALL"
    });
    // The one-retry budget is shared with the emitted-call denial, so a relentless provider costs exactly
    // one extra call and no more.
    expect(provider.requests).toHaveLength(3);
    await expect(runtimeFor(new RejectingFinalizationProvider(true)).run(agent, {
      input: "What is the result?",
      sessionId: "relentless-message-session"
    })).rejects.toThrow(/MALFORMED_FUNCTION_CALL/);
  });

  it("does not fire for a turn that ended any other way", async () => {
    const empty: ModelResponse = { content: "", raw: { provider: "test", finishReason: "MAX_TOKENS" } };
    expect(modelResponseRejectedToolCall(empty)).toBe(false);
    expect(modelResponseFinishReason(empty)).toBe("MAX_TOKENS");
    expect(modelResponseRejectedToolCall({ content: "" })).toBe(false);
    expect(modelResponseFinishReason({ content: "" })).toBeUndefined();
    // Read case-insensitively, and across the three shapes adapters record.
    expect(modelResponseRejectedToolCall({ content: "", raw: { finishReason: "malformed_function_call" } })).toBe(true);
    expect(modelResponseFinishReason({ content: "", raw: { stopReason: "max_tokens" } })).toBe("max_tokens");
    expect(modelResponseFinishReason({ content: "", raw: { finishReasons: ["length"] } })).toBe("length");
  });
});
