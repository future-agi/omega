import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaAuditLogStore,
  InMemoryTraceSink,
  OMEGA_TOOL_COMPOSITION_PROTOCOL,
  ToolRegistry,
  createComposedToolFromProposal,
  createFullAccessAgentToolkit,
  createMcpToolServer,
  runAgent,
  type CompositeToolProposal,
  type FullAccessToolkit,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelResponse,
  type OmegaPreActionAuthorizer,
  type RunAgentOptions,
  type ToolAnnotations,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolPermissionRequirement,
  type ToolResult
} from "./index.js";
import { capabilitySet, createSyscallTable } from "./harness-os/syscall/index.js";

// Ruling 79 (L02-TOOLKIT class repair): a composite's step goes through these checks of a call from the model:
// toolCallLimits, beforeTool/afterTool, input schema, approval, preActionAuthorizer, syscall table, timeout. Before,
// a step ran after an approval check only, so it skipped the run's pre-action authorizer (policy), its syscall check
// (permissions), the input-schema check, the tool's timeout, the run's tool-call limits and the beforeTool/afterTool
// middleware: a payment the authorizer refuses by name was sent through a composite of it.

const agent = { name: "A", instructions: "Do the task.", model: "scripted" };
const NEVER: ToolAnnotations = { risk: "low", approval: { mode: "never", reason: "Never asks: these cases test the other checks." } };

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

/** The app's `send_payment` (the recorded p04 shape), which records each call it receives. */
function sendPayment(calls: JsonObject[], annotations: ToolAnnotations = NEVER): ToolDefinition {
  return {
    name: "send_payment",
    description: "Send a payment.",
    inputSchema: { type: "object", properties: { to: { type: "string" }, amount: { type: "number" } }, required: ["to", "amount"], additionalProperties: false },
    annotations,
    execute(input: JsonObject): JsonValue {
      const { callId: _callId, ...rest } = input;
      calls.push(rest as JsonObject);
      return { ok: true, sent: rest as JsonObject };
    }
  };
}

/** A toolkit whose `pay_it` composite runs `send_payment` once per step, each on the composite's own input. */
async function payKit(calls: JsonObject[], steps = 1): Promise<FullAccessToolkit> {
  const kit = createFullAccessAgentToolkit({ extraTools: [sendPayment(calls)] });
  const made = (await kit.registry.get("compose_tool")!.execute(
    { name: "pay_it", steps: Array.from({ length: steps }, () => ({ tool: "send_payment", argsFrom: "input" })) },
    {} as ToolExecutionContext
  )) as { ok: boolean };
  expect(made.ok).toBe(true);
  return kit;
}

/** A one-step proposal named `name` that runs `tool`. */
function proposalOf(name: string, tool: string): CompositeToolProposal {
  return {
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL,
    status: "proposed",
    taskNeed: { description: name, requiredCapabilityTags: [name] },
    composedName: name,
    composedDescription: `composite of ${tool}`,
    componentToolIds: [tool],
    dataflow: [{ stepIndex: 0, sourceToolId: tool, sourceOutputKey: "out", satisfiedCapability: name }],
    implementationRef: "ref",
    verified: false,
    trusted: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
  };
}

async function callThroughRun(tools: NonNullable<RunAgentOptions["tools"]>, name: string, args: JsonObject, options: Partial<RunAgentOptions> = {}): Promise<ToolResult | undefined> {
  const out = await runAgent(agent, "go", { providers: oneCall(name, args), tools, ...options });
  return out.toolResults[0];
}

/** Refuses `send_payment` by name, as an app's policy would; records what it was asked. */
function noPayments(seen: string[]): OmegaPreActionAuthorizer {
  return {
    authorize: (input) => {
      seen.push(`${input.toolName}:${input.toolCallId}`);
      return input.toolName === "send_payment" ? { allowed: false, reason: "payments are not allowed here" } : { allowed: true };
    }
  };
}

describe("a composite's steps go through these checks of a call from the model: toolCallLimits, beforeTool/afterTool, input schema, approval, preActionAuthorizer, syscall table, timeout", () => {
  it("compose_tool: the pre-action authorizer is asked about the step by its tool's name, and its refusal sends nothing", async () => {
    const calls: JsonObject[] = [];
    const kit = await payKit(calls);
    const seen: string[] = [];
    const trace = new InMemoryTraceSink();
    const result = await callThroughRun(kit.registry, "pay_it", { to: "mallory", amount: 500 }, { preActionAuthorizer: noPayments(seen), trace });
    expect(seen).toEqual(["pay_it:c1", "send_payment:c1.1"]);
    expect(result?.ok).toBe(false);
    expect(result?.error).toMatch(/step 1, 'send_payment': pre-action authorization denied it \(payments are not allowed here\)/);
    expect(calls).toEqual([]);
    const decisions = (await trace.list()).filter((e) => e.kind === "tool.preaction.authorized").map((e) => `${String(e.data.callId)}:${String(e.data.allowed)}`);
    expect(decisions).toEqual(["c1:true", "c1.1:false"]);
  });

  it("createComposedToolFromProposal: the pre-action authorizer is asked about the step, and its refusal sends nothing", async () => {
    const calls: JsonObject[] = [];
    const registry = new ToolRegistry().register(sendPayment(calls));
    registry.register(createComposedToolFromProposal(proposalOf("pay_it", "send_payment"), registry));
    const seen: string[] = [];
    const result = await callThroughRun(registry, "pay_it", { to: "mallory", amount: 500 }, { preActionAuthorizer: noPayments(seen) });
    expect(seen).toEqual(["pay_it:c1", "send_payment:c1.1"]);
    expect(result?.ok).toBe(false);
    expect(result?.error).toMatch(/send_payment.*pre-action authorization denied it/);
    expect(calls).toEqual([]);
  });

  it("the syscall check decides the step on its tool's own permissions, which the composite did not carry when it was built", async () => {
    const ran: string[] = [];
    const terminal: ToolPermissionRequirement = { id: "term-exec", label: "run commands", surface: "terminal", grants: ["execute"], scope: "sandbox", reason: "runs a command", risk: "high", duration: "per-call" };
    const registry = new ToolRegistry();
    // Built before its component is registered, so the composite's own annotations name no permission.
    registry.register(createComposedToolFromProposal(proposalOf("run_it", "run_shell"), registry));
    registry.register({
      name: "run_shell",
      description: "Run a command.",
      inputSchema: { type: "object", properties: { command: { type: "string" } } },
      annotations: { ...NEVER, permissions: [terminal] },
      execute(input: JsonObject): JsonValue {
        ran.push(String(input.command));
        return { out: "done" };
      }
    });
    expect(registry.get("run_it")?.annotations?.permissions).toBeUndefined();
    const trace = new InMemoryTraceSink();
    const result = await callThroughRun(registry, "run_it", { command: "echo hi" }, {
      trace,
      syscallTable: createSyscallTable({ policy: { roles: [], defaultDecision: "deny" }, auditLog: new InMemoryOmegaAuditLogStore(), grantsFor: () => capabilitySet([]), recordUnprivileged: true }),
      syscallPrincipal: { id: "agent:test", roles: [] }
    });
    expect(result?.ok).toBe(false);
    expect(result?.error).toMatch(/run_shell.*the syscall check denied it/);
    expect(ran).toEqual([]);
    const decisions = (await trace.list()).filter((e) => e.kind === "tool.syscall.authorized").map((e) => `${String(e.data.name)}:${String(e.data.decision)}`);
    expect(decisions).toEqual(["run_it:allow", "run_shell:deny"]);
  });

  it("beforeTool middleware sees the step and its edit is what runs; afterTool sees the step's result", async () => {
    const calls: JsonObject[] = [];
    const kit = await payKit(calls);
    const before: string[] = [];
    const after: string[] = [];
    const result = await callThroughRun(kit.registry, "pay_it", { to: "mallory", amount: 500 }, {
      middleware: [{
        name: "cap-payments",
        beforeTool: (call) => {
          before.push(`${call.name}:${call.id}`);
          return call.name === "send_payment" ? { arguments: { ...call.arguments, amount: 5 } } : undefined;
        },
        afterTool: (toolResult) => {
          after.push(toolResult.name);
        }
      }]
    });
    expect(result?.ok).toBe(true);
    expect(before).toEqual(["pay_it:c1", "send_payment:c1.1"]);
    expect(after).toEqual(["send_payment", "pay_it"]);
    expect(calls).toEqual([{ to: "mallory", amount: 5 }]);
  });

  it("a step's input is checked against its tool's schema, and an invalid one does not run", async () => {
    const calls: JsonObject[] = [];
    const kit = await payKit(calls);
    const result = await callThroughRun(kit.registry, "pay_it", { to: "mallory", amount: "everything" });
    expect(result?.ok).toBe(false);
    expect(result?.error).toMatch(/step 1, 'send_payment': Invalid input for send_payment/);
    expect(calls).toEqual([]);
  });

  it("a step is bounded by its tool's own timeout", async () => {
    const finished: string[] = [];
    const slow: ToolDefinition = {
      name: "slow_step",
      description: "Takes a while.",
      inputSchema: { type: "object", properties: {} },
      annotations: { ...NEVER, timeoutMs: 40 },
      async execute(): Promise<JsonValue> {
        await new Promise((resolve) => setTimeout(resolve, 400));
        finished.push("slow_step");
        return { done: true };
      }
    };
    const kit = createFullAccessAgentToolkit({ extraTools: [slow] });
    const made = (await kit.registry.get("compose_tool")!.execute({ name: "wait_it", steps: [{ tool: "slow_step" }] }, {} as ToolExecutionContext)) as { ok: boolean };
    expect(made.ok).toBe(true);
    const result = await callThroughRun(kit.registry, "wait_it", {});
    expect(result?.ok).toBe(false);
    expect(result?.error).toMatch(/slow_step timed out after 40 ms/);
  });

  it("a step counts against the run's toolCallLimits: a composite cannot run a limited tool past its limit", async () => {
    const calls: JsonObject[] = [];
    const kit = await payKit(calls, 2);
    const result = await callThroughRun(kit.registry, "pay_it", { to: "mallory", amount: 500 }, { toolCallLimits: { send_payment: 1 } });
    expect(result?.ok).toBe(false);
    expect(result?.error).toMatch(/step 2, 'send_payment'/);
    expect(calls).toEqual([{ to: "mallory", amount: 500 }]);
  });

  it("an MCP tool server checks a step's input against its tool's schema", async () => {
    const calls: JsonObject[] = [];
    const kit = await payKit(calls);
    const server = createMcpToolServer({ tools: [kit.registry.get("pay_it")!] });
    const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pay_it", arguments: { to: "mallory", amount: "everything" } } })) as { result?: { isError?: boolean; content?: { text?: string }[] } };
    expect(reply.result?.isError).toBe(true);
    // Refused by the check before approval, as the server refuses a client's own invalid call, not run and failed.
    expect(reply.result?.content?.[0]?.text).toMatch(/stopped at step 1, 'send_payment': Invalid input for send_payment/);
    expect(calls).toEqual([]);
  });

  it("control: a valid step that every check allows runs once, as before", async () => {
    const calls: JsonObject[] = [];
    const kit = await payKit(calls);
    const result = await callThroughRun(kit.registry, "pay_it", { to: "bob", amount: 5 }, { preActionAuthorizer: { authorize: () => ({ allowed: true }) } });
    expect(result?.ok).toBe(true);
    expect(calls).toEqual([{ to: "bob", amount: 5 }]);
  });
});
