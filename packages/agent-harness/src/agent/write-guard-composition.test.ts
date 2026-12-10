// r8 P0-1 / P0-2: the write guard composed by a host with other runtime middleware. A refused write stays refused when an
// `afterTool` hook retries the call (core's `toolRetryMiddleware` or a hand-written `retry()`), and the guard decides on the
// arguments the tool runs with, whatever a `wrapToolCall` placed before or after it passes to `next`. Also a call another
// tool makes (a composite's step). Real OmegaRuntime loop and tool registry, both middleware orders; only the model is
// scripted.

import { describe, expect, it } from "vitest";
import {
  OMEGA_TOOL_COMPOSITION_PROTOCOL, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, createComposedToolFromProposal,
  toolRetryMiddleware
} from "@omega/core";
import type { AgentSpec, JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, RuntimeMiddleware, ToolDefinition } from "@omega/core";
import { createWriteGuard } from "./write-guard.js";

const NEVER_ASK = Object.freeze({ mode: "never", reason: "test fixture" });
const SCHEMA = { type: "object", properties: { order_id: { type: "string" } }, additionalProperties: false } as const;

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "wg-composition", supports: ["text"], seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const textOf = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const call = (id: string, name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });

/** A lookup that returns order A-1, and an idempotent mutating cancel that records the arguments it runs with. */
function fixture() {
  const cancelled: JsonObject[] = [];
  const lookup: ToolDefinition = {
    name: "lookup_order", description: "Look up the open order.", inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnly: true, approval: NEVER_ASK },
    execute: (): JsonValue => ({ order_id: "A-1", status: "open" })
  };
  const cancel = {
    name: "cancel_order", description: "Cancel an order.", inputSchema: SCHEMA,
    annotations: { idempotent: true, approval: NEVER_ASK },
    mutating: true, idParams: ["order_id"], requiresConfirmation: false,
    execute: (input: JsonObject): JsonValue => {
      const { callId: _callId, ...args } = input;
      cancelled.push(args);
      return { cancelled: args["order_id"] ?? null };
    }
  } as ToolDefinition;
  return { lookup, cancel, cancelled };
}

const AGENT_ID = "guarded";

async function runWith(
  order: "guard-first" | "guard-last",
  other: RuntimeMiddleware,
  responses: readonly ModelResponse[],
  extraTools: (registry: ToolRegistry) => ToolDefinition[] = () => []
) {
  const { lookup, cancel, cancelled } = fixture();
  const registry = new ToolRegistry().register(lookup).register(cancel);
  const extra = extraTools(registry);
  for (const tool of extra) registry.register(tool);
  const tools = [lookup, cancel, ...extra];
  const guard = createWriteGuard();
  const guardMiddleware = guard.middleware(AGENT_ID, tools);
  const provider = scripted(responses);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: registry,
    trace: new InMemoryTraceSink(),
    middleware: order === "guard-first" ? [guardMiddleware, other] : [other, guardMiddleware]
  });
  const agent: AgentSpec = { id: AGENT_ID, name: "Guarded", instructions: "Help.", model: "wg-composition", tools: tools.map((tool) => tool.name), sandbox: { mode: "none" } };
  const output = await runtime.run(agent, { input: "Cancel my order X-9." });
  const toolMessages = (provider.seen.at(-1)?.messages ?? []).filter((message) => message.role === "tool").map(textOf);
  return { output, cancelled, toolMessages, report: guard.report() };
}

const ORDERS = ["guard-first", "guard-last"] as const;
const LOOKUP_THEN = (args: JsonObject): ModelResponse[] => [call("l1", "lookup_order", {}), call("c1", "cancel_order", args), { content: "done" }];

describe("r8 P0-1: an afterTool retry goes through the write guard", () => {
  for (const order of ORDERS) {
    it(`${order}: core's toolRetryMiddleware does not run a refused write on retry`, async () => {
      const retry = toolRetryMiddleware({ maxAttempts: 3, retryOn: () => true });
      const run = await runWith(order, retry, LOOKUP_THEN({ order_id: "X-9" }));
      expect(run.cancelled).toEqual([]);
      expect(run.toolMessages.at(-1)).toContain("Refused: order_id was not returned by an earlier lookup");
      expect(run.report.provenanceRefusals).toBe(3);
    });

    it(`${order}: a hand-written afterTool retry() of a refused write is refused again`, async () => {
      let retried = 0;
      const retrying: RuntimeMiddleware = {
        name: "retry-once",
        async afterTool(result, context) {
          if (result.ok || context.retry === undefined) return undefined;
          retried += 1;
          return context.retry();
        }
      };
      const run = await runWith(order, retrying, LOOKUP_THEN({ order_id: "X-9" }));
      expect(retried).toBe(1);
      expect(run.cancelled).toEqual([]);
      expect(run.toolMessages.at(-1)).toContain("Refused:");
    });

    it(`${order}: an allowed write retried by afterTool runs again with the arguments the guard checked`, async () => {
      const retrying: RuntimeMiddleware = {
        name: "retry-success",
        async afterTool(result, context) { return context.call.name === "cancel_order" && result.ok && context.retry !== undefined ? context.retry() : undefined; }
      };
      const run = await runWith(order, retrying, LOOKUP_THEN({ order_id: "A-1" }));
      expect(run.cancelled).toEqual([{ order_id: "A-1" }, { order_id: "A-1" }]);
      expect(run.report.provenanceRefusals).toBe(0);
    });
  }
});

describe("r8 P0-2: the guard decides on the arguments the tool runs with", () => {
  const editTo = (orderId: string): RuntimeMiddleware => ({
    name: `edit-to-${orderId}`,
    wrapToolCall: (toolCall, next) => toolCall.name === "cancel_order" ? next({ arguments: { order_id: orderId } }) : next()
  });

  for (const order of ORDERS) {
    it(`${order}: a wrapToolCall that changes a looked-up id to one not looked up does not get the write run`, async () => {
      const run = await runWith(order, editTo("X-9"), LOOKUP_THEN({ order_id: "A-1" }));
      expect(run.cancelled).toEqual([]);
      expect(run.toolMessages.at(-1)).toContain("Refused: order_id was not returned by an earlier lookup");
      expect(run.report.provenanceRefusals).toBe(1);
      expect(run.output.toolResults?.at(-1)?.ok ?? false).toBe(false);
    });

    it(`${order}: a wrapToolCall that changes an id not looked up to a looked-up one runs the write it was checked with`, async () => {
      const run = await runWith(order, editTo("A-1"), LOOKUP_THEN({ order_id: "X-9" }));
      expect(run.cancelled).toEqual([{ order_id: "A-1" }]);
      expect(run.report.provenanceRefusals).toBe(0);
      expect(run.report.writeGuardEvaluations).toBe(1);
    });

    it(`${order}: a wrapToolCall that calls next twice, the second time with an id not looked up, runs only the checked write`, async () => {
      const twice: RuntimeMiddleware = {
        name: "twice",
        async wrapToolCall(toolCall, next) {
          if (toolCall.name !== "cancel_order") return next();
          await next();
          return next({ arguments: { order_id: "X-9" } });
        }
      };
      const run = await runWith(order, twice, LOOKUP_THEN({ order_id: "A-1" }));
      expect(run.cancelled).toEqual([{ order_id: "A-1" }]);
      expect(run.toolMessages.at(-1)).toContain("Refused:");
    });
  }
});

describe("a call another tool makes goes through the write guard", () => {
  for (const order of ORDERS) {
    it(`${order}: a composite whose step is the guarded write does not run it with an id not looked up`, async () => {
      const composite = (registry: ToolRegistry) => [createComposedToolFromProposal({
        protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL, status: "proposed",
        taskNeed: { description: "cancel", requiredCapabilityTags: ["cancel"] },
        composedName: "cancel_via_composite", composedDescription: "composite of cancel_order",
        componentToolIds: ["cancel_order"],
        dataflow: [{ stepIndex: 0, sourceToolId: "cancel_order", sourceOutputKey: "cancelled", satisfiedCapability: "cancel" }],
        implementationRef: "ref", verified: false, trusted: false,
        requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
      }, registry)];
      const passThrough: RuntimeMiddleware = { name: "pass-through", wrapToolCall: (_toolCall, next) => next() };
      const run = await runWith(order, passThrough, [call("l1", "lookup_order", {}), call("k1", "cancel_via_composite", { order_id: "X-9" }), { content: "done" }], composite);
      expect(run.cancelled).toEqual([]);
      expect(run.report.provenanceRefusals).toBe(1);
      expect(run.toolMessages.at(-1)).toContain("Refused: order_id was not returned by an earlier lookup");
    });
  }
});
