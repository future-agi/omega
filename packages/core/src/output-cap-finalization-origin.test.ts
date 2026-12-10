import { describe, expect, it } from "vitest";

import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Synthetic providers only. A capped reply carries the provider's max_tokens stop reason.
const capped = (content: string, toolCalls?: ModelResponse["toolCalls"]): ModelResponse =>
  ({ content, ...(toolCalls ? { toolCalls } : {}), raw: { stopReason: "max_tokens" } });
const lookupCall = [{ id: "lookup-1", name: "lookup", arguments: {} }];
const done: ModelResponse = { content: "Done", raw: { stopReason: "end_turn" } };

function fixture(maxTurns: number, respond: (request: ModelRequest, call: number) => ModelResponse, continueOnOutputTruncation = true) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "finalization-origin",
    supports: ["text"],
    async generate(request) {
      const call = requests.length;
      if (call > maxTurns + 1) throw new Error("Unexpected dispatch past the finalization allowance");
      requests.push(request);
      return respond(request, call);
    }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(defineTool({
      name: "lookup", description: "Look up the result.", inputSchema: { type: "object" }, execute: () => "ready"
    })),
    maxTurns
  });
  const run = () => runtime.run({
    id: "answer", name: "Answer", instructions: "Answer the question.", model: provider.id, tools: ["lookup"]
  }, { input: "What is the result?" }, { ...(continueOnOutputTruncation ? { continueOnOutputTruncation } : {}), initialReasoningEffort: "high" });
  return { requests, run };
}

/** The last non-system message of what the provider was sent. */
function conversationalTail(request: ModelRequest | undefined) {
  return [...(request?.messages ?? [])].reverse().find((message) => message.role !== "system");
}

describe("output-cap recovery follows where finalization was scheduled", () => {
  it.each([
    {
      name: "early finalization after an empty reply, then a capped tool call on the last ordinary turn",
      maxTurns: 3,
      script: [{ content: "", toolCalls: lookupCall } as ModelResponse, { content: "" }, capped("", lookupCall)],
      turn: 2
    },
    {
      name: "early finalization entered through a cap, then a capped tool call on the last ordinary turn",
      maxTurns: 4,
      script: [{ content: "" }, capped("Part"), capped("Part"), capped("", lookupCall)],
      turn: 3
    }
  ])("$name keeps the truncation verdict without another paid call", async ({ maxTurns, script, turn }) => {
    const { requests, run } = fixture(maxTurns, (_, call) => script[call] ?? done);
    await expect(run()).rejects.toMatchObject({ code: "OMEGA_FINAL_RESPONSE_REQUIRED", reason: "output_truncated", turn });
    expect(requests).toHaveLength(script.length);
  });

  it("keeps the existing denial retry for a capped tool call when output-cap recovery is off", async () => {
    const script: ModelResponse[] = [{ content: "", toolCalls: lookupCall }, { content: "" }, capped("", lookupCall)];
    const { requests, run } = fixture(3, (_, call) => script[call] ?? done, false);
    expect((await run()).content).toBe("Done");
    expect(requests).toHaveLength(4);
  });

  it("keeps the truncation verdict for repeated capped tool calls in finalization scheduled at the turn limit", async () => {
    const { requests, run } = fixture(1, (_, call) => call === 0 ? capped("Visible partial") : capped("", lookupCall));
    await expect(run()).rejects.toMatchObject({ code: "OMEGA_FINAL_RESPONSE_REQUIRED", reason: "output_truncated" });
    expect(requests).toHaveLength(3);
  });

  it("turns reasoning off for the answer-only retry after a visible cap on the last regular turn", async () => {
    // Caps whenever reasoning is on; answers once it is off.
    const { requests, run } = fixture(1, (request) => request.reasoningEffort === "" ? done : capped("Visible partial"));
    expect((await run()).content).toBe("Done");
    expect(requests.map((request) => request.reasoningEffort)).toEqual(["high", ""]);
    expect(conversationalTail(requests[1])?.role).toBe("user");
  });

  it("does not let a stale continue re-ask stand in for the empty-reply finalization continuation", async () => {
    const { requests, run } = fixture(6, (_, call) => call === 0 ? capped("Part") : call === 1 ? { content: "" } : done);
    expect((await run()).content).toBe("Done");
    const tail = conversationalTail(requests[2]);
    expect(tail?.role).toBe("user");
    expect(String(tail?.content)).toMatch(/previous reply was empty/i);
  });

  it("keeps a single answer-only re-ask at the tail when it belongs to this attempt (control)", async () => {
    const { requests, run } = fixture(2, (request, call) =>
      call === 0 ? { content: "", toolCalls: lookupCall } : request.reasoningEffort === "" ? done : capped("Visible partial"));
    expect((await run()).content).toBe("Done");
    const finalRequest = requests[2];
    const tail = conversationalTail(finalRequest);
    expect(tail?.role).toBe("user");
    expect(tail?.metadata).toMatchObject({ runtimeContinuation: "output_truncation", answerOnly: true, capTurn: 1 });
    expect((finalRequest?.messages ?? []).filter((message) => message.role === "user" && /previous reply was empty/i.test(String(message.content)))).toHaveLength(0);
  });
});
