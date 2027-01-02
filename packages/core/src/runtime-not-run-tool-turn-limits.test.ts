import { describe, expect, it } from "vitest";

import { ProviderRegistry } from "./models.js";
import { OmegaRunLimitExceededError } from "./runtime-middleware.js";
import { OmegaRuntime, type OmegaRuntimeOptions, type RuntimeToolCallBudget } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ToolCall } from "./types.js";

/**
 * A tool-call turn the runtime does not run still counts against the run's tool-call limits.
 *
 * The calls of a turn the provider cut at its output limit do not run, but the model asked for them, so they
 * count toward `toolCallLimits`, `maxToolCalls` and a shared `toolCallBudget`, as every planned call does. A
 * model whose output cap is too small for one tool call is cut on every turn; without the count, an unbounded
 * run (`unboundedTurns`) asked it again forever. A turn the provider declined ends the run first: its calls are
 * not counted, and the run returns the decline. Every provider here is scripted: no model is called.
 */

const REQUEST_CAP = 12;

interface Probe {
  readonly provider: ModelProvider;
  readonly requests: ModelRequest[];
}

/**
 * A provider that is cut at its output limit on every tool-bearing turn, with `callsPerTurn` calls, and
 * answers "Done." on a final-response turn. It refuses a request past `REQUEST_CAP`, so a run the limits do
 * not bound fails instead of looping.
 */
function alwaysCut(callsPerTurn: number, extra: Partial<ModelResponse> = { raw: { finishReason: "length" } }): Probe {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    generate: async (request) => {
      requests.push(request);
      if (requests.length > REQUEST_CAP) throw new Error(`scripted provider: request ${requests.length} is past the cap`);
      if (request.toolChoice === "none") return { content: "Done." };
      const toolCalls: ToolCall[] = Array.from({ length: callsPerTurn }, (_unused, index) => ({
        id: `call_${requests.length}_${index + 1}`,
        name: "write_note",
        arguments: { text: "hel" }
      }));
      return { content: "", toolCalls, ...extra };
    }
  };
  return { provider, requests };
}

function runtimeFor(provider: ModelProvider, executed: string[], options: Partial<OmegaRuntimeOptions> = {}): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(defineTool({
      name: "write_note",
      description: "Write a note.",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      execute: (input) => {
        executed.push(String(input.text));
        return { written: true };
      }
    })),
    trace: new InMemoryTraceSink(),
    ...options
  });
}

const agent: AgentSpec = {
  id: "not-run-limits-agent",
  name: "Not-run limits agent",
  instructions: "Use the tool.",
  model: "scripted-model",
  tools: ["write_note"],
  sandbox: { mode: "none" }
};

/** A host budget like the chat's per-turn ledger: it admits up to `limit` calls in all and records each claim. */
function ledger(limit: number): RuntimeToolCallBudget & { readonly claims: number[] } {
  let remaining = limit;
  const claims: number[] = [];
  return {
    claims,
    claim(requested) {
      claims.push(requested);
      const admitted = Math.min(requested, remaining);
      remaining -= admitted;
      return { admitted, remaining };
    }
  };
}

const notRunMarkers = (toolResults: readonly { readonly metadata?: Record<string, unknown> }[]) =>
  toolResults.map((result) => result.metadata?.runtimeNotRun ?? null);

describe("a turn cut at the output limit counts against the tool-call limits", () => {
  it("toolCallLimits: a cut turn whose calls pass the '*' limit throws OMEGA_TOOL_CALL_LIMIT before anything runs", async () => {
    const { provider, requests } = alwaysCut(3);
    const executed: string[] = [];
    const runtime = runtimeFor(provider, executed, { maxTurns: 4, toolCallLimits: { "*": 2 } });

    const error = await runtime.run(agent, { input: "Write the notes.", sessionId: "cut-limit" }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(OmegaRunLimitExceededError);
    expect(error).toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT", limit: 2, attempted: 3, toolName: "*", turn: 0 });
    expect(requests).toHaveLength(1);
    expect(executed).toEqual([]);
  });

  it("toolCallLimits: the calls of a cut turn count toward a later turn's check", async () => {
    const write = (id: string): ToolCall => ({ id, name: "write_note", arguments: { text: id } });
    const replies: ModelResponse[] = [
      { content: "", toolCalls: [write("cut_1"), write("cut_2")], raw: { stopReason: "max_tokens" } },
      { content: "", toolCalls: [write("again_1")] },
      { content: "This reply must never be requested." }
    ];
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "scripted-model",
      supports: ["text"],
      generate: async (request) => {
        requests.push(request);
        const reply = replies.shift();
        if (reply === undefined) throw new Error("scripted provider: no reply left");
        return reply;
      }
    };
    const executed: string[] = [];
    const runtime = runtimeFor(provider, executed, { toolCallLimits: { write_note: 2 } });

    await expect(runtime.run(agent, { input: "Write the notes.", sessionId: "cut-limit-later" })).rejects.toMatchObject({
      code: "OMEGA_TOOL_CALL_LIMIT",
      limit: 2,
      attempted: 3,
      toolName: "write_note",
      turn: 1
    });
    expect(requests).toHaveLength(2);
    expect(executed).toEqual([]);
  });

  it("maxToolCalls: an unbounded run that is cut on every turn reaches its tool-call cap and finalizes", async () => {
    const { provider, requests } = alwaysCut(1);
    const executed: string[] = [];
    const runtime = runtimeFor(provider, executed, { unboundedTurns: true });

    const result = await runtime.run(agent, { input: "Write the note.", sessionId: "cut-max-tool-calls" }, { maxToolCalls: 2 });

    expect(result.content).toBe("Done.");
    expect(executed).toEqual([]);
    expect(requests.map((request) => request.toolChoice ?? null)).toEqual([null, null, "none"]);
    expect(notRunMarkers(result.toolResults)).toEqual(["output_limit_stop", "output_limit_stop"]);
  });

  it("toolCallBudget: each cut turn claims its calls from the shared budget, and an exhausted budget finalizes", async () => {
    const { provider, requests } = alwaysCut(3);
    const executed: string[] = [];
    const budget = ledger(4);
    const runtime = runtimeFor(provider, executed, { unboundedTurns: true });

    const result = await runtime.run(agent, { input: "Write the notes.", sessionId: "cut-shared-budget" }, { toolCallBudget: budget });

    expect(result.content).toBe("Done.");
    expect(executed).toEqual([]);
    expect(budget.claims).toEqual([3, 3]);
    expect(requests.map((request) => request.toolChoice ?? null)).toEqual([null, null, "none"]);
    expect(notRunMarkers(result.toolResults)).toEqual(Array.from({ length: 6 }, () => "output_limit_stop"));
  });

  it("onToolResult: a host's finalize directive on a cut turn's result makes the next turn the final one", async () => {
    const { provider, requests } = alwaysCut(1);
    const executed: string[] = [];
    const runtime = runtimeFor(provider, executed, { maxTurns: 6 });

    const result = await runtime.run(agent, { input: "Write the note.", sessionId: "cut-finalize" }, {
      onToolResult: () => ({ action: "finalize", reason: "host budget spent" })
    });

    expect(result.content).toBe("Done.");
    expect(executed).toEqual([]);
    expect(requests.map((request) => request.toolChoice ?? null)).toEqual([null, "none"]);
  });
});

describe("a declined turn ends the run before its calls are counted", () => {
  const declined = { decline: { kind: "classifier_refusal", providerReason: "refusal" } } as const;

  it("toolCallLimits: a declined turn whose calls pass the '*' limit returns the decline, not the limit error", async () => {
    const { provider, requests } = alwaysCut(3, declined);
    const executed: string[] = [];
    const runtime = runtimeFor(provider, executed, { toolCallLimits: { "*": 2 } });

    const result = await runtime.run(agent, { input: "Write the notes.", sessionId: "declined-limit" });

    expect(result.decline).toEqual(declined.decline);
    expect(requests).toHaveLength(1);
    expect(executed).toEqual([]);
    expect(notRunMarkers(result.toolResults)).toEqual(["provider_declined", "provider_declined", "provider_declined"]);
  });

  it("toolCallBudget and maxToolCalls: a declined turn claims nothing from the shared budget", async () => {
    const { provider, requests } = alwaysCut(3, declined);
    const executed: string[] = [];
    const budget = ledger(2);
    const runtime = runtimeFor(provider, executed);

    const result = await runtime.run(agent, { input: "Write the notes.", sessionId: "declined-budget" }, {
      toolCallBudget: budget,
      maxToolCalls: 1
    });

    expect(result.decline).toEqual(declined.decline);
    expect(requests).toHaveLength(1);
    expect(budget.claims).toEqual([]);
    expect(notRunMarkers(result.toolResults)).toEqual(["provider_declined", "provider_declined", "provider_declined"]);
  });
});

it("bounds repeated cut plans even without a turn cap or a raw response", async () => {
  const { provider, requests } = alwaysCut(1, { truncation: { kind: "max_tokens", providerReason: "length" } });
  const executed: string[] = [];
  const runtime = runtimeFor(provider, executed, { unboundedTurns: true });
  await expect(runtime.run(agent, { input: "Write the note." })).rejects.toMatchObject({
    name: "OmegaOutputLimitRepeatedError", code: "OMEGA_OUTPUT_LIMIT_REPEATED", limit: 3
  });
  expect(requests).toHaveLength(3);
  expect(executed).toEqual([]);
  expect(requests[1]?.messages.some(message => String(message.content).includes("fewer or smaller"))).toBe(true);
});
