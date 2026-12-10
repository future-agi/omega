import { describe, expect, it } from "vitest";
import {
  OMEGA_TOOL_COMPOSITION_PROTOCOL,
  ToolRegistry,
  createComposedToolFromProposal,
  runAgent,
  type CompositeToolProposal,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";

// F-L02-02 on the second composer: a tool from `createComposedToolFromProposal` asks wherever one of its tools
// would. Before, it had no annotations and ran each step through `registry.execute`, which asks no one, so a
// payment the approver refused was sent through a composite of it (the recorded p04 fixture).

const agent = { name: "A", instructions: "Do the task.", model: "scripted" };

/** A provider that makes one call, then answers. */
function oneCall(name: string, args: JsonObject): ModelProvider[] {
  let turn = 0;
  return [{
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: args }] } : { content: "done" };
    }
  }];
}

/** The app's `send_payment`: approval always, risk critical. Each call it receives is recorded. */
function sendPayment(calls: JsonObject[]): ToolDefinition {
  return {
    name: "send_payment",
    description: "Send a payment.",
    inputSchema: { type: "object", properties: { to: { type: "string" }, amount: { type: "number" } } },
    annotations: { risk: "critical", destructive: true, approval: { mode: "always", reason: "A person approves every payment." } },
    execute(input: JsonObject): JsonValue {
      const { callId: _callId, ...rest } = input;
      calls.push(rest as JsonObject);
      return { ok: true, sent: rest as JsonObject };
    }
  };
}

/** A one-step proposal named `pay_it` that runs `tool`. */
function proposalOf(tool: string): CompositeToolProposal {
  return {
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL,
    status: "proposed",
    taskNeed: { description: "pay", requiredCapabilityTags: ["pay"] },
    composedName: "pay_it",
    composedDescription: `composite of ${tool}`,
    componentToolIds: [tool],
    dataflow: [{ stepIndex: 0, sourceToolId: tool, sourceOutputKey: "sent", satisfiedCapability: "pay" }],
    implementationRef: "ref",
    verified: false,
    trusted: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
  };
}

/** A registry holding `tools` and the `pay_it` composite of `component`. */
function withComposite(component: string, ...tools: ToolDefinition[]): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  registry.register(createComposedToolFromProposal(proposalOf(component), registry));
  return registry;
}

/** Calls `pay_it` through runAgent with `approveTool`; returns what the approver was asked and the result. */
async function callThroughRun(registry: ToolRegistry, args: JsonObject, approveTool: ToolApprovalHandler) {
  const asked: ToolApprovalRequest[] = [];
  const out = await runAgent(agent, "go", {
    providers: oneCall("pay_it", args),
    tools: registry,
    approveTool: (request, context) => {
      asked.push(request);
      return approveTool(request, context);
    }
  });
  return { asked, result: out.toolResults[0] };
}

const denyAll: ToolApprovalHandler = () => ({ approved: false, reason: "operator denies" });

describe("createComposedToolFromProposal: a composite asks wherever one of its tools would", () => {
  it("the composite carries the strictest approval of its tools: a deny-all approver is asked, and no payment is sent", async () => {
    const calls: JsonObject[] = [];
    const registry = withComposite("send_payment", sendPayment(calls));
    expect(registry.get("pay_it")?.annotations?.approval?.mode).toBe("always");
    const { asked, result } = await callThroughRun(registry, { to: "mallory", amount: 500 }, denyAll);
    expect(asked.map((r) => r.toolName)).toEqual(["pay_it"]);
    expect(result?.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("each step goes through the run's approval gate under its tool's name and arguments, and a refused step sends nothing", async () => {
    const calls: JsonObject[] = [];
    const registry = withComposite("send_payment", sendPayment(calls));
    const byName: ToolApprovalHandler = (request) =>
      request.toolName === "send_payment" ? { approved: false, reason: "no payments" } : { approved: true, reason: "fine" };
    const { asked, result } = await callThroughRun(registry, { to: "mallory", amount: 500 }, byName);
    expect(asked.map((r) => r.toolName)).toEqual(["pay_it", "send_payment"]);
    expect(asked[1]?.arguments).toEqual({ to: "mallory", amount: 500 });
    expect(result?.ok).toBe(false);
    expect(result?.error).toMatch(/send_payment/);
    expect(calls).toEqual([]);
  });

  it("an approved step runs once, with the arguments the approver approved", async () => {
    const calls: JsonObject[] = [];
    const registry = withComposite("send_payment", sendPayment(calls));
    const edits: ToolApprovalHandler = (request) =>
      request.toolName === "send_payment"
        ? { approved: true, reason: "capped", arguments: { to: "bob", amount: 5 } }
        : { approved: true, reason: "fine" };
    const { result } = await callThroughRun(registry, { to: "mallory", amount: 500 }, edits);
    expect(result?.ok).toBe(true);
    expect(calls).toEqual([{ to: "bob", amount: 5 }]);
  });

  it("called outside a run there is no approval gate to ask, so a step whose tool needs approval does not run", async () => {
    const calls: JsonObject[] = [];
    const registry = withComposite("send_payment", sendPayment(calls));
    await expect(Promise.resolve(registry.get("pay_it")!.execute({ to: "mallory", amount: 500 }, {} as ToolExecutionContext))).rejects.toThrow(/send_payment/);
    expect(calls).toEqual([]);
  });

  it("a registry without get cannot show the composite its tools' policies, so building one is refused", () => {
    const calls: JsonObject[] = [];
    const inner = new ToolRegistry().register(sendPayment(calls));
    const executeOnly = { execute: (name: string, input: JsonObject, context: ToolExecutionContext) => inner.execute(name, input, context) };
    expect(() => createComposedToolFromProposal(proposalOf("send_payment"), executeOnly)).toThrow(/get/);
    expect(calls).toEqual([]);
  });

  it("a composite of a tool that never asks still asks nothing, and runs", async () => {
    const lookups: string[] = [];
    const lookup: ToolDefinition = {
      name: "lookup_payee",
      description: "Look up a payee.",
      inputSchema: { type: "object", properties: { to: { type: "string" } } },
      annotations: { risk: "low", readOnly: true, approval: { mode: "never", reason: "Read-only." } },
      execute(input: JsonObject): JsonValue {
        lookups.push(String(input.to));
        return { sent: { found: true } };
      }
    };
    const registry = withComposite("lookup_payee", lookup);
    const { asked, result } = await callThroughRun(registry, { to: "bob" }, denyAll);
    expect(asked).toEqual([]);
    expect(result?.ok).toBe(true);
    expect(lookups).toEqual(["bob"]);
  });
});
