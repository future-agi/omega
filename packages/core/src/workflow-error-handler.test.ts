// Step error handlers: `onError` on an agent or tool step, `"error"` edges and `defineWorkflow({ stepDefaults })`.
// New options and result fields are passed and read through casts, so this file compiles before the types declare them.
// Every model is scripted and every tool is a local function: no provider, no network.
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  agentStep,
  createOmega,
  defineTool,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowEdge,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type JsonValue
} from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

interface Summary { readonly nodeId: string; readonly kind: string; readonly attempts: number; readonly name: string; readonly code?: string }
interface Handled { readonly error: Summary; readonly by: string; readonly goto?: readonly string[]; readonly update?: JsonObject }
type Handler = (error: Summary, input: JsonValue) => unknown;

const handledOf = (run: AgentWorkflowRunOutput, nodeId: string): Handled | undefined =>
  (run.steps.find((step) => step.nodeId === nodeId) as unknown as { errorHandled?: Handled } | undefined)?.errorHandled;
const stepOf = (run: AgentWorkflowRunOutput, nodeId: string) => run.steps.find((step) => step.nodeId === nodeId);
const ran = (run: AgentWorkflowRunOutput) => run.steps.map((step) => step.nodeId);

class PaymentError extends Error {
  override name = "PaymentError";
  readonly code = "E_PAY";
  constructor(message: string) { super(message); }
}

interface Calls { readonly charge: number[]; readonly refund: JsonValue[]; readonly ship: number[] }

/** input -> charge -> (ship | refund) -> output. `charge` always throws; the edges are the caller's. */
function payments(options: { retry?: object; onError?: Handler; error?: () => unknown; edges?: "ordinary" | "error"; defaults?: object; failOnError?: boolean } = {}) {
  const calls: Calls = { charge: [], refund: [], ship: [] };
  const charge = defineTool({
    name: "charge", description: "Always fails.", inputSchema: { type: "object", additionalProperties: true },
    execute: (): JsonValue => { calls.charge.push(calls.charge.length + 1); throw (options.error ?? (() => new Error("card declined secret-token")))(); }
  });
  const refund = defineTool({
    name: "refund", description: "Compensates.", inputSchema: { type: "object", additionalProperties: true },
    execute: (input: JsonObject): JsonValue => { calls.refund.push(input); return { refunded: true }; }
  });
  const ship = defineTool({
    name: "ship", description: "Ships.", inputSchema: { type: "object", additionalProperties: true },
    execute: (): JsonValue => { calls.ship.push(1); return { shipped: true }; }
  });
  const kind = options.edges === "error" ? "error" : "next";
  const build = () => defineWorkflow({
    id: "payments", name: "Payments",
    ...(options.defaults === undefined ? {} : { stepDefaults: options.defaults as never }),
    steps: [
      inputStep("input"),
      toolStep("charge", charge, { retry: options.retry ?? { maxAttempts: 2 }, ...(options.onError === undefined ? {} : { onError: options.onError }) } as never),
      toolStep("refund", refund), toolStep("ship", ship), outputStep("output")
    ],
    edges: [
      workflowEdge("input", "charge"),
      workflowEdge("charge", "ship"),
      workflowEdge("charge", "refund", { kind: kind as never }),
      workflowEdge("ship", "output"), workflowEdge("refund", "output")
    ]
  }).workflow;
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry(), tools: new ToolRegistry().register(charge).register(refund).register(ship) })
  });
  return { calls, build, runner, run: (signal?: AbortSignal) => runner.run(build(), { input: { order: 7 }, ...(signal === undefined ? {} : { signal }) }) };
}

describe("workflow step error handlers", () => {
  it("onError on a tool step runs once after the last retry and routes to the declared compensation step", async () => {
    const seen: Summary[] = [];
    const f = payments({ onError: (error) => { seen.push(error); return { goto: "refund" }; } });
    const run = await f.run();
    expect(run.status).toBe("succeeded");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.attempts).toBe(2);
    expect(f.calls.charge).toHaveLength(2);
    expect(f.calls.refund).toHaveLength(1);
    expect(f.calls.ship).toHaveLength(0);
    expect(stepOf(run, "charge")!.status).toBe("succeeded");
    expect(handledOf(run, "charge")).toMatchObject({ by: "onError", goto: ["refund"] });
  });

  it("the error summary holds the step id, kind, attempts, error name and own code, and no message text", async () => {
    const seen: Summary[] = [];
    const received: unknown[] = [];
    const draft = agent({ id: "drafter", name: "Drafter", model: "failing-model", instructions: "Draft.", memory: false });
    const model = scriptedModel({ id: "failing-model", turns: [new PaymentError("card declined secret-token"), new PaymentError("card declined secret-token")] });
    const workflow = defineWorkflow({
      id: "summary", name: "Summary",
      steps: [
        inputStep("input"),
        agentStep("draft", draft, { retry: { maxAttempts: 2, retryOn: (error: unknown) => { received.push(error); return true; } },
          onError: (error: Summary) => { seen.push(error); return {}; } } as never),
        outputStep("output")
      ]
    });
    const run = await createOmega({ providers: [model] }).runWorkflow(workflow, "go");
    expect(received).toHaveLength(1);
    const thrown = received[0] as { name?: unknown; code?: unknown };
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]!).sort()).toEqual(["attempts", "code", "kind", "name", "nodeId"].filter((key) => key !== "code" || typeof thrown.code === "string"));
    expect(seen[0]).toMatchObject({ nodeId: "draft", kind: "agent", attempts: 2, name: typeof thrown.name === "string" ? thrown.name : "Error" });
    expect(JSON.stringify(handledOf(run, "draft"))).not.toContain("secret-token");
    // A tool step's error reaches the step masked: the summary has the generic name and no code.
    const tool = payments({ error: () => new PaymentError("card declined secret-token"), onError: (error) => { seen.push(error); return { goto: "refund" }; } });
    await tool.run();
    expect(seen[1]).toEqual({ nodeId: "charge", kind: "tool", attempts: 2, name: "Error" });
  });

  it("an agent step's onError update reduces into a declared state channel and is the compensation step's input", async () => {
    const inputs: JsonValue[] = [];
    const repairTool = defineTool({
      name: "repair", description: "Repairs.", inputSchema: { type: "object", additionalProperties: true },
      execute: (input: JsonObject): JsonValue => { inputs.push(input); return { repaired: true }; }
    });
    const draft = agent({ id: "drafter", name: "Drafter", model: "failing-model", instructions: "Draft.", memory: false });
    const model = scriptedModel({ id: "failing-model", turns: [new Error("down"), new Error("down")] });
    const workflow = defineWorkflow({
      id: "channel", name: "Channel", state: { channels: { notes: { reducer: "last" } } },
      steps: [
        inputStep("input"),
        agentStep("draft", draft, { retry: { maxAttempts: 2 }, onError: () => ({ goto: "repair", update: { notes: "fallback-notes" } }) } as never),
        toolStep("repair", repairTool), outputStep("output", { inputFrom: "state" })
      ],
      edges: [workflowEdge("input", "draft"), workflowEdge("draft", "repair"), workflowEdge("repair", "output")]
    });
    const run = await createOmega({ providers: [model], tools: [repairTool] }).runWorkflow(workflow, "go");
    expect(run.status).toBe("succeeded");
    expect(JSON.stringify(inputs)).toContain("fallback-notes");
    expect(JSON.stringify(run.output)).toContain("fallback-notes");
    expect(handledOf(run, "draft")).toMatchObject({ by: "onError", update: { notes: "fallback-notes" } });
  });

  it("an error edge is taken only when its source fails: on success the step routes by its ordinary edges", async () => {
    const failing = payments({ edges: "error" });
    const run = await failing.run();
    expect(run.status).toBe("succeeded");
    expect(handledOf(run, "charge")).toMatchObject({ by: "errorEdges", goto: ["refund"] });
    expect(failing.calls.refund).toHaveLength(1);
    expect(failing.calls.ship).toHaveLength(0);
    // The source succeeds: only the ordinary edge runs, the error edge stays idle.
    const calls: string[] = [];
    const ok = defineTool({ name: "ok", description: "Works.", inputSchema: { type: "object", additionalProperties: true }, execute: (): JsonValue => { calls.push("ok"); return { fine: true }; } });
    const next = defineTool({ name: "next", description: "Next.", inputSchema: { type: "object", additionalProperties: true }, execute: (): JsonValue => { calls.push("next"); return { n: 1 }; } });
    const undo = defineTool({ name: "undo", description: "Undo.", inputSchema: { type: "object", additionalProperties: true }, execute: (): JsonValue => { calls.push("undo"); return { u: 1 }; } });
    const workflow = defineWorkflow({
      id: "idle-error-edge", name: "Idle error edge",
      steps: [inputStep("input"), toolStep("work", ok), toolStep("next", next), toolStep("undo", undo), outputStep("output")],
      edges: [workflowEdge("input", "work"), workflowEdge("work", "next"), workflowEdge("work", "undo", { kind: "error" as never }), workflowEdge("next", "output"), workflowEdge("undo", "output")]
    }).workflow;
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry(), tools: new ToolRegistry().register(ok).register(next).register(undo) }) });
    const good = await runner.run(workflow, { input: {} });
    expect(good.status).toBe("succeeded");
    expect(calls).toEqual(["ok", "next"]);
    expect(handledOf(good, "work")).toBeUndefined();
  });

  it("onError's goto may name an error edge's target: the failure routes there and the ordinary edge stays idle", async () => {
    const f = payments({ edges: "error", onError: () => ({ goto: "refund" }) });
    const run = await f.run();
    expect(run.status).toBe("succeeded");
    expect(handledOf(run, "charge")).toMatchObject({ by: "onError", goto: ["refund"] });
    expect(f.calls.refund).toHaveLength(1);
    expect(f.calls.ship).toHaveLength(0);
  });

  it("a handler that returns an update without goto continues along the step's ordinary edges with that update as its output", async () => {
    const f = payments({ onError: () => ({ update: { recovered: true } }) });
    const run = await f.run();
    expect(run.status).toBe("succeeded");
    // Ordinary edges: charge -> ship and charge -> refund are both "next", so both run.
    expect(f.calls.ship).toHaveLength(1);
    expect(f.calls.refund).toHaveLength(1);
    expect(stepOf(run, "charge")!.output).toEqual({ recovered: true });
    expect(handledOf(run, "charge")).toMatchObject({ by: "onError", update: { recovered: true } });
    expect(handledOf(run, "charge")!.goto).toBeUndefined();
  });

  it("a handler that throws or returns a route to an undeclared step leaves the step failed with error_handler_failed or error_handler_invalid", async () => {
    const thrown = await payments({ onError: () => { throw new Error("handler broke"); } }).run().catch((error: unknown) => error);
    const undeclared = await payments({ onError: () => ({ goto: "nowhere" }) }).run().catch((error: unknown) => error);
    const extra = await payments({ onError: () => ({ goto: "refund", retry: true }) }).run().catch((error: unknown) => error);
    const failure = (outcome: unknown): { run: AgentWorkflowRunOutput | undefined; message: string } => {
      const run = outcome as AgentWorkflowRunOutput;
      return { run: Array.isArray(run?.steps) ? run : undefined, message: outcome instanceof Error ? outcome.message : "" };
    };
    for (const [outcome, code] of [[thrown, "error_handler_failed"], [undeclared, "error_handler_invalid"], [extra, "error_handler_invalid"]] as const) {
      const { run, message } = failure(outcome);
      expect(run).toBeDefined();
      expect(run!.status).toBe("failed");
      const step = stepOf(run!, "charge")!;
      expect(step.status).toBe("failed");
      expect(step.error).toContain("card declined");
      expect((step.metadata as JsonObject | undefined)?.failure).toBe(code);
      expect(message).toBe("");
    }
  });

  it("only failures a retry could see reach onError: a cancelled run does not, a thrown tool error does", async () => {
    const seen: Summary[] = [];
    const controller = new AbortController();
    const f = payments({ error: () => { controller.abort(); return new Error("card declined secret-token"); }, onError: (error) => { seen.push(error); return { goto: "refund" }; } });
    const cancelled = await f.run(controller.signal).catch((error: unknown) => error);
    expect(seen).toHaveLength(0);
    expect(f.calls.refund).toHaveLength(0);
    expect(cancelled).toBeDefined();
    const live = payments({ onError: (error) => { seen.push(error); return { goto: "refund" }; } });
    expect((await live.run()).status).toBe("succeeded");
    expect(seen).toHaveLength(1);
  });

  it("resuming from the checkpoint after a handled failure runs the compensation step without re-running the failed step or its handler", async () => {
    let handlerCalls = 0;
    const f = payments({ onError: () => { handlerCalls += 1; return { goto: "refund" }; } });
    const workflow = f.build();
    const first = await f.run();
    expect(first.status).toBe("succeeded");
    const chargeCalls = f.calls.charge.length;
    const refunds = f.calls.refund.length;
    const checkpoint = first.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("charge"))!;
    expect(checkpoint).toBeDefined();
    const previousSteps = first.steps.filter((step) => step.superstep <= checkpoint.superstep);
    expect(previousSteps.map((step) => step.nodeId)).not.toContain("refund");
    const resumed = await f.runner.resume(workflow, { input: { order: 7 } }, { checkpoint, previousSteps, previousCheckpoints: first.checkpoints.filter((item) => item.id !== checkpoint.id) } as never);
    expect(resumed.status).toBe("succeeded");
    expect(ran(resumed)).toContain("refund");
    expect(ran(resumed)).not.toContain("ship");
    expect(f.calls.ship).toHaveLength(0);
    expect(f.calls.refund).toHaveLength(refunds + 1);
    expect(f.calls.charge).toHaveLength(chargeCalls);
    expect(handlerCalls).toBe(1);
    expect(handledOf(resumed, "charge")).toMatchObject({ by: "onError" });
  });

  it("stepDefaults retry and onError apply to every agent and tool step, and a step's own retry or onError replaces them", async () => {
    const defaultSeen: string[] = [];
    const ownSeen: string[] = [];
    const calls = { a: 0, b: 0 };
    const mk = (name: "a" | "b") => defineTool({ name, description: name, inputSchema: { type: "object", additionalProperties: true },
      execute: (): JsonValue => { calls[name] += 1; throw new Error(`${name} failed`); } });
    const a = mk("a"), b = mk("b");
    const recover = defineTool({ name: "recover", description: "r", inputSchema: { type: "object", additionalProperties: true }, execute: (): JsonValue => ({ ok: true }) });
    const defaults = { retry: { maxAttempts: 3 }, onError: (error: Summary) => { defaultSeen.push(error.nodeId); return { goto: "recover" }; } };
    const original = { retry: { maxAttempts: 1 }, onError: (error: Summary) => { ownSeen.push(error.nodeId); return { goto: "recover" }; } };
    const aStep = toolStep("a", a);
    const bStep = toolStep("b", b, original as never);
    const workflow = defineWorkflow({
      id: "defaults", name: "Defaults", stepDefaults: defaults as never,
      steps: [inputStep("input"), aStep, bStep, toolStep("recover", recover), outputStep("output")],
      edges: [workflowEdge("input", "a"), workflowEdge("input", "b"), workflowEdge("a", "recover"), workflowEdge("b", "recover"), workflowEdge("recover", "output")]
    }).workflow;
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry(), tools: new ToolRegistry().register(a).register(b).register(recover) }) });
    const run = await runner.run(workflow, { input: {} });
    expect(run.status).toBe("succeeded");
    expect(calls).toEqual({ a: 3, b: 1 });
    expect(defaultSeen).toEqual(["a"]);
    expect(ownSeen).toEqual(["b"]);
    // The caller's step objects are not changed by the defaults.
    expect((aStep.node as unknown as { onError?: unknown }).onError).toBeUndefined();
    expect(aStep.node.config?.retry).toBeUndefined();
  });

  it("defineWorkflow refuses misplaced error handling: onError or an error edge on an unsupported step, a conditional or loop error edge, and a malformed stepDefaults", () => {
    const tool = defineTool({ name: "t", description: "t", inputSchema: { type: "object" }, execute: (): JsonValue => ({}) });
    const define = (steps: unknown[], edges: unknown[], extra: object = {}) => () => defineWorkflow({ id: "bad", name: "Bad", steps: steps as never, edges: edges as never, ...extra });
    const base = [inputStep("input"), toolStep("t", tool), toolStep("u", tool), outputStep("output")];
    const wire = [workflowEdge("input", "t"), workflowEdge("t", "u"), workflowEdge("u", "output")];
    expect(define([inputStep("input"), { id: "pick", kind: "decision", onError: () => undefined }, outputStep("output")],
      [workflowEdge("input", "pick"), workflowEdge("pick", "output")])).toThrow("Node \"pick\" of kind \"decision\" cannot have onError; only agent and tool steps can.");
    expect(() => toolStep("t", tool, { onError: "retry" } as never)).toThrow("A workflow step's onError must be a function.");
    expect(define([inputStep("input"), { id: "t", kind: "tool", config: { tool: "t" }, onError: "retry" }, outputStep("output")],
      [workflowEdge("input", "t"), workflowEdge("t", "output")])).toThrow("Node \"t\" onError must be a function.");
    expect(define(base, [...wire, workflowEdge("input", "u", { id: "bad-source", kind: "error" as never })])).toThrow("Error edge \"bad-source\" must leave an agent or tool step.");
    expect(define(base, [...wire, workflowEdge("t", "output", { id: "bad-cond", kind: "error" as never, condition: { exists: true } })])).toThrow("Error edge \"bad-cond\" cannot have a condition.");
    expect(define(base, [...wire, { id: "bad-loop", source: "u", target: "t", kind: "error", loop: { maxIterations: 2 } }])).toThrow("Error edge \"bad-loop\" cannot be a loop edge.");
    expect(define(base, wire, { stepDefaults: "none" })).toThrow("defineWorkflow stepDefaults must be an object.");
    expect(define(base, wire, { stepDefaults: { timeout: 1 } })).toThrow("defineWorkflow stepDefaults accepts only retry and onError.");
    expect(define(base, wire, { stepDefaults: { onError: "x" } })).toThrow("defineWorkflow stepDefaults onError must be a function.");
    expect(define(base, wire, { stepDefaults: { retry: { maxAttempts: 2, backoffFactor: 0.5 } } })).toThrow(/backoffFactor/);
    expect(define(base, wire, { stepDefaults: { retry: { maxAttempts: 2 }, onError: () => undefined } })).not.toThrow();
  });
});
