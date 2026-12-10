import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ToolRegistry,
  defineTool,
  isWorkflowInterrupt,
  workflowInterrupt,
  WorkflowInterruptError
} from "./index.js";
import type { JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunnerOptions } from "./workflow.js";

// A tool run by a workflow tool step pauses the run with workflowInterrupt(); a resume re-runs the tool, and the
// call returns the answer given under the waiting step's resumeKey (LangGraph's interrupt()).

type Ask = (payload: JsonValue) => JsonValue;

function refundFlow(config: Record<string, JsonValue> = {}): AgentWorkflow {
  return {
    id: "refund", name: "Refund", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "lookupOrder", kind: "tool", config: { tool: "refund_order", arguments: { amount: 40 }, ...config } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.lookupOrder.content" } }
    ],
    edges: [
      { id: "input-lookup", source: "input", target: "lookupOrder" },
      { id: "lookup-final", source: "lookupOrder", target: "final" }
    ]
  };
}

function setup(body: (ask: Ask) => JsonValue, options: { journal?: boolean; runner?: AgentWorkflowRunnerOptions["stepHooks"] } = {}) {
  const calls: string[] = [];
  const tools = new ToolRegistry().register(defineTool({
    name: "refund_order",
    description: "Refund an order after a person says yes.",
    inputSchema: { type: "object", properties: { amount: { type: "number" } } },
    execute() {
      calls.push("ran");
      return body((payload) => workflowInterrupt(payload));
    }
  }));
  const journal = options.journal === true ? { journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "interrupt-run" } } : {};
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ tools, trace, ...journal });
  const runner = new AgentWorkflowRunner({ runtime, ...(options.runner === undefined ? {} : { stepHooks: options.runner }) });
  return { calls, runner, trace };
}

function waitingOf(run: { readonly steps: readonly { readonly status: string; readonly waiting?: unknown }[] }) {
  return [...run.steps].reverse().find((step) => step.status === "waiting")?.waiting as Record<string, JsonValue> | undefined;
}

describe("workflowInterrupt() inside a workflow tool step", () => {
  it("a tool step that calls workflowInterrupt ends the run waiting with kind interrupt and its payload", async () => {
    const { runner, calls } = setup((ask) => ({ refunded: ask({ ask: "Refund 40 USD?" }) }));
    const run = await runner.run(refundFlow(), { input: "order-7" });
    expect(run.status).toBe("waiting");
    expect(calls).toEqual(["ran"]);
    const waiting = waitingOf(run);
    expect(waiting).toMatchObject({ kind: "wait", interrupt: true, nodeId: "lookupOrder", resumeKey: "lookupOrder:interrupt:0", input: { ask: "Refund 40 USD?" } });
    expect(run.checkpoints.at(-1)?.phase).toBe("waiting");
  });

  it("resuming with workflowResumes re-runs the tool and workflowInterrupt returns the resume value", async () => {
    const { runner, calls } = setup((ask) => ({ refunded: ask({ ask: "Refund 40 USD?" }) }));
    const workflow = refundFlow();
    const first = await runner.run(workflow, { input: "order-7" });
    const resumeKey = String(waitingOf(first)?.resumeKey);
    const resumed = await runner.resume(workflow, { input: "order-7", metadata: { workflowResumes: { [resumeKey]: "yes" } } }, { checkpoint: first.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(calls).toEqual(["ran", "ran"]);
    expect(resumed.output).toEqual({ refunded: "yes" });
  });

  it("a tool with two workflowInterrupt calls pauses twice, with ordinal resume keys, and finishes after both answers", async () => {
    const { runner } = setup((ask) => ({ first: ask("amount ok?"), second: ask("send email?") }));
    const workflow = refundFlow();
    const first = await runner.run(workflow, { input: "x" });
    expect(waitingOf(first)?.resumeKey).toBe("lookupOrder:interrupt:0");
    const answers: Record<string, JsonValue> = { "lookupOrder:interrupt:0": true };
    const second = await runner.resume(workflow, { input: "x", metadata: { workflowResumes: answers } }, { checkpoint: first.checkpoints.at(-1)! });
    expect(second.status).toBe("waiting");
    expect(waitingOf(second)).toMatchObject({ resumeKey: "lookupOrder:interrupt:1", input: "send email?" });
    const done = await runner.resume(workflow, { input: "x", metadata: { workflowResumes: { ...answers, "lookupOrder:interrupt:1": false } } },
      { checkpoint: second.checkpoints.at(-1)! });
    expect(done.status).toBe("succeeded");
    expect(done.output).toEqual({ first: true, second: false });
  });

  it("a later resume needs only the new answer: earlier answers stay with the paused step", async () => {
    const { runner } = setup((ask) => ({ first: ask("amount ok?"), second: ask("send email?") }));
    const workflow = refundFlow();
    const first = await runner.run(workflow, { input: "x" });
    const second = await runner.resume(workflow, { input: "x", metadata: { workflowResumes: { "lookupOrder:interrupt:0": "yes" } } }, { checkpoint: first.checkpoints.at(-1)! });
    expect(waitingOf(second)).toMatchObject({ resumeKey: "lookupOrder:interrupt:1", answered: { "lookupOrder:interrupt:0": "yes" } });
    const done = await runner.resume(workflow, { input: "x", metadata: { workflowResumes: { "lookupOrder:interrupt:1": "no" } } }, { checkpoint: second.checkpoints.at(-1)! });
    expect(done.status).toBe("succeeded");
    expect(done.output).toEqual({ first: "yes", second: "no" });
  });

  it("a pause is not retried under retry maxAttempts and writes no tool.finished failure", async () => {
    const { runner, calls, trace } = setup((ask) => ask("go?"));
    const run = await runner.run(refundFlow({ retry: { maxAttempts: 3, backoffMs: 0 } }), { input: "x" });
    expect(run.status).toBe("waiting");
    expect(calls).toEqual(["ran"]);
    const events = trace.events;
    expect(events.filter((event) => event.kind === "workflow.step.retrying")).toEqual([]);
    expect(events.filter((event) => event.kind === "tool.finished")).toEqual([]);
  });

  it("afterToolNode is not called for an interrupted attempt", async () => {
    const after: string[] = [];
    const { runner } = setup((ask) => ask("go?"), { runner: { afterToolNode: (_context, result) => { after.push(String(result.ok)); } } });
    const workflow = refundFlow();
    const first = await runner.run(workflow, { input: "x" });
    expect(after).toEqual([]);
    await runner.resume(workflow, { input: "x", metadata: { workflowResumes: { "lookupOrder:interrupt:0": "ok" } } }, { checkpoint: first.checkpoints.at(-1)! });
    expect(after).toEqual(["true"]);
  });

  it("the tool journal does not replay or refuse the re-run after an interrupt", async () => {
    const { runner, calls } = setup((ask) => ({ answer: ask("go?") }), { journal: true });
    const workflow = refundFlow();
    const first = await runner.run(workflow, { input: "x" });
    expect(first.status).toBe("waiting");
    const resumed = await runner.resume(workflow, { input: "x", metadata: { workflowResumes: { "lookupOrder:interrupt:0": "go" } } }, { checkpoint: first.checkpoints.at(-1)! });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ answer: "go" });
    expect(calls).toEqual(["ran", "ran"]);
  });

  it("workflowInterrupt outside a workflow tool step throws a typed error", () => {
    let caught: unknown;
    try { workflowInterrupt("hello"); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(WorkflowInterruptError);
    expect((caught as WorkflowInterruptError).code).toBe("outside_tool_step");
    expect(isWorkflowInterrupt(caught)).toBe(false);
  });

  it("an unresumed checkpoint is still resumable (waiting frontier counts an interrupting tool step)", async () => {
    const { runner, calls } = setup((ask) => ask("go?"));
    const workflow = refundFlow();
    const first = await runner.run(workflow, { input: "x" });
    const again = await runner.resume(workflow, { input: "x" }, { checkpoint: first.checkpoints.at(-1)! });
    expect(again.status).toBe("waiting");
    expect(waitingOf(again)?.resumeKey).toBe("lookupOrder:interrupt:0");
    expect(calls).toEqual(["ran", "ran"]);
  });

  it("config.interrupts false makes workflowInterrupt throw instead of pausing", async () => {
    const { runner } = setup((ask) => ask("go?"));
    const run = await runner.run(refundFlow({ interrupts: false }), { input: "x" });
    expect(run.status).toBe("failed");
    expect(JSON.stringify(run.steps.find((step) => step.nodeId === "lookupOrder")?.error)).toContain("interrupts");
  });

  it("a non-JSON payload is refused with a TypeError", async () => {
    const { runner } = setup(() => workflowInterrupt({ when: new Date(0) } as unknown as JsonValue));
    const run = await runner.run(refundFlow(), { input: "x" });
    expect(run.status).toBe("failed");
    expect(String(run.steps.find((step) => step.nodeId === "lookupOrder")?.error)).toContain("JSON");
  });

  it("a call outside a tool step says where it may run and what to use between steps", () => {
    let caught: unknown;
    try { workflowInterrupt("hello"); } catch (error) { caught = error; }
    expect((caught as WorkflowInterruptError).message)
      .toBe("workflowInterrupt() runs only inside a tool that a workflow tool step calls; call it from that tool, or use waitStep() for a pause between steps.");
  });

  it("a step with interrupts off names the setting to remove", async () => {
    const { runner } = setup((ask) => ask("go?"));
    const run = await runner.run(refundFlow({ interrupts: false }), { input: "x" });
    const error = JSON.stringify(run.steps.find((step) => step.nodeId === "lookupOrder")?.error);
    expect(error).toContain("Remove interrupts: false from this step's config to let it pause.");
    expect(error).toContain("Step: lookupOrder.");
  });

  it("a non-JSON payload names the field, its type and a way to convert it", async () => {
    const { runner } = setup(() => workflowInterrupt({ ask: "go?", when: new Date(0) } as unknown as JsonValue));
    const run = await runner.run(refundFlow(), { input: "x" });
    const error = String(run.steps.find((step) => step.nodeId === "lookupOrder")?.error);
    expect(error).toContain("$.when is a Date");
    expect(error).toContain("toISOString()");
  });
});
