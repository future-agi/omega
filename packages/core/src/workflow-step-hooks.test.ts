// Workflow step hooks: agent run options, tool steps gated, edited or supplied, and tool progress. Every model
// is scripted (deterministic).
import { describe, expect, it } from "vitest";
import {
  agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, subworkflowStep, tool, toolStep
} from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { JsonValue, ToolResult } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflowStreamEvent } from "./workflow.js";
import {
  composeWorkflowAgentRunOptions, reportToolProgress, type WorkflowAgentRunOptions, type WorkflowStepHooks, type WorkflowToolNodeHookContext
} from "./workflow-step-hooks.js";

const MODEL_ID = "step-hooks-scripted-deterministic";

/** input -> helper (scripted agent that calls `note` once) -> save (tool step) -> final. */
function fixture(options: { readonly saveFails?: boolean } = {}) {
  const notes: string[] = [];
  const saves: Array<Record<string, unknown>> = [];
  const model = scriptedModel({
    id: MODEL_ID,
    turns: [
      { content: "", toolCalls: [{ id: "call_note_1", name: "note", arguments: { text: "hello" } }], usage: { inputTokens: 12, outputTokens: 3 } },
      { content: "Noted.", usage: { inputTokens: 20, outputTokens: 2 } }
    ]
  });
  const note = tool({
    name: "note",
    description: "Keep a note.",
    inputSchema: { text: "string" },
    execute: async ({ text }: { text: string }) => { notes.push(text); return { kept: text }; }
  });
  const save = tool({
    name: "save_report",
    description: "Save a report.",
    inputSchema: { title: "string" },
    annotations: { destructive: true },
    execute: async (args: { title: string }) => {
      reportToolProgress({ done: 1, total: 3 });
      reportToolProgress({ done: 2, total: 3 });
      reportToolProgress("almost");
      if (options.saveFails === true) throw new Error("disk is full (scripted)");
      saves.push({ title: args.title }); // The runner also passes the step's callId; keep what the tool was asked.
      return { saved: args.title };
    }
  });
  const helper = agent({ id: "helper", name: "Helper", model: MODEL_ID, instructions: "Help.", memory: false, tools: [note] });
  const workflow = defineWorkflow({
    id: "hooked",
    name: "Hooked",
    steps: [inputStep("input"), agentStep("helper", helper), toolStep("save", save, { arguments: { title: "Q3" } }), outputStep("final")]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  return { app, workflow, notes, saves, model, tools: [note, save] };
}

/** Hooks that record what they saw, in order. */
function recorder(overrides: Partial<WorkflowStepHooks> = {}) {
  const seen: string[] = [];
  const results: Array<{ readonly result: ToolResult; readonly supplied: boolean; readonly arguments: unknown }> = [];
  const hooks: WorkflowStepHooks = {
    agentRunOptions: (ctx) => ({
      onToolExecutionStarted: (call) => { seen.push(`${ctx.node.id}:started:${call.name}:${call.id}`); },
      onToolExecutionSettled: (result) => { seen.push(`${ctx.node.id}:settled:${result.name}:${String(result.ok)}`); },
      onModelResponse: (response) => { seen.push(`${ctx.node.id}:model:${response.usage?.outputTokens ?? "?"}`); }
    }),
    beforeToolNode: (ctx) => { seen.push(`${ctx.node.id}:before:${ctx.toolName}`); },
    afterToolNode: (ctx, result, outcome) => {
      seen.push(`${ctx.node.id}:after:${String(result.ok)}`);
      results.push({ result, supplied: outcome.supplied, arguments: outcome.arguments });
    },
    onToolNodeProgress: (ctx, update) => { seen.push(`${ctx.node.id}:progress:${JSON.stringify(update)}`); },
    ...overrides
  };
  return { hooks, seen, results };
}

describe("workflow step hooks, scripted (deterministic) model", () => {
  it("adds run options to agent steps and sees tool steps before, during and after they run, in order", async () => {
    const { app, workflow, notes, saves } = fixture();
    const { hooks, seen, results } = recorder();
    const events: AgentWorkflowStreamEvent[] = [];
    const run = await app.runWorkflow(workflow, "go", { stepHooks: hooks, onEvent: (event) => { events.push(event); } });
    expect(run.status).toBe("succeeded");
    expect(notes).toEqual(["hello"]);
    expect(saves).toEqual([{ title: "Q3" }]);
    expect(seen).toEqual([
      "helper:model:3",
      "helper:started:note:call_note_1",
      "helper:settled:note:true",
      "helper:model:2",
      "save:before:save_report",
      'save:progress:{"done":1,"total":3}',
      'save:progress:{"done":2,"total":3}',
      'save:progress:"almost"',
      "save:after:true"
    ]);
    expect(results[0]).toMatchObject({ supplied: false, arguments: { title: "Q3" }, result: { ok: true, content: { saved: "Q3" } } });
    // The runner's own events still flow next to the hook's listeners.
    expect(events.map((event) => event.kind)).toContain("workflow.step.finished");
  });

  it("an agent step's hook sees the run input the runtime gets, and the model's prompt starts with the agent's instructions and that input", async () => {
    const { app, workflow, model } = fixture();
    const inputs: unknown[] = [];
    const hooks: WorkflowStepHooks = { agentRunOptions: (ctx) => { inputs.push({ node: ctx.node.id, input: ctx.runInput.input }); return undefined; } };
    const run = await app.runWorkflow(workflow, "go", { stepHooks: hooks, sessionId: "session-1" });
    expect(run.status).toBe("succeeded");
    expect(inputs).toEqual([{ node: "helper", input: "go" }]);
    const first = model.requests[0]!.messages;
    expect(first.map((message) => [message.role, message.content])).toEqual([["system", "Help."], ["user", "go"]]);
  });

  it("a supplied result stands for the call: the tool does not run and the step's output is that result", async () => {
    const { app, workflow, saves } = fixture();
    const recorded: ToolResult = { id: "recorded_1", name: "save_report", ok: true, content: { saved: "from the journal" } };
    const { hooks, results } = recorder({ beforeToolNode: () => ({ result: recorded }) });
    const run = await app.runWorkflow(workflow, "go", { stepHooks: hooks });
    expect(run.status).toBe("succeeded");
    expect(saves).toEqual([]);
    const step = run.steps.find((item) => item.nodeId === "save");
    expect(step?.toolResult).toMatchObject({ ok: true, content: { saved: "from the journal" } });
    expect(results).toMatchObject([{ supplied: true }]);
  });

  it("a gate that throws fails the step with its error and the tool never runs", async () => {
    const { app, workflow, saves } = fixture();
    const { hooks } = recorder({ beforeToolNode: () => { throw new Error("Rejected by the reviewer: wrong quarter"); } });
    const run = await app.runWorkflow(workflow, "go", { stepHooks: hooks });
    expect(run.status).toBe("failed");
    expect(saves).toEqual([]);
    expect(run.steps.find((item) => item.nodeId === "save")).toMatchObject({ status: "failed", error: "Rejected by the reviewer: wrong quarter" });
  });

  it("edited arguments are the ones the tool runs with", async () => {
    const { app, workflow, saves } = fixture();
    const { hooks, results } = recorder({ beforeToolNode: (ctx: WorkflowToolNodeHookContext) => ({ arguments: { ...ctx.arguments, title: "Q4" } }) });
    const run = await app.runWorkflow(workflow, "go", { stepHooks: hooks });
    expect(run.status).toBe("succeeded");
    expect(saves).toEqual([{ title: "Q4" }]);
    expect(results[0]?.arguments).toEqual({ title: "Q4" });
    expect(saves).toHaveLength(1);
  });

  it("a failing tool reaches afterToolNode as a failed result before its step fails", async () => {
    const { app, workflow } = fixture({ saveFails: true });
    const { hooks, seen, results } = recorder();
    const run = await app.runWorkflow(workflow, "go", { stepHooks: hooks });
    expect(run.status).toBe("failed");
    expect(seen.slice(-2)).toEqual(['save:progress:"almost"', "save:after:false"]);
    expect(results[0]?.result).toMatchObject({ ok: false });
    expect(results[0]?.result.error).toContain("disk is full (scripted)");
  });

  it("without hooks nothing listens: reportToolProgress is a no-op and the run is unchanged", async () => {
    expect(reportToolProgress({ done: 1 })).toBe(false);
    const { app, workflow, saves } = fixture();
    const run = await app.runWorkflow(workflow, "go");
    expect(run.status).toBe("succeeded");
    expect(saves).toEqual([{ title: "Q3" }]);
  });

  it("resumeWorkflow and the bare runner pass hooks too, and child workflows inherit them", async () => {
    const { app, workflow } = fixture();
    const parent = defineWorkflow({ id: "outer", name: "Outer", steps: [inputStep("input"), subworkflowStep("inner", workflow), outputStep("final")] });
    const { hooks, seen } = recorder();
    const run = await app.runWorkflow(parent, "go", { stepHooks: hooks });
    expect(run.status).toBe("succeeded");
    expect(seen).toContain("save:before:save_report");

    const second = fixture();
    const bare = recorder();
    // The bare runner finds tools on its runtime: register the workflow's tools on a fresh app.
    const runtime = createOmega({ providers: [second.model], tools: second.tools, trace: new InMemoryTraceSink() }).runtime;
    const runner = new AgentWorkflowRunner({ runtime, agents: second.workflow.agents.map((item) => "spec" in item ? item.spec : item), stepHooks: bare.hooks });
    const first = await runner.run(second.workflow.workflow, { input: "go" });
    expect(first.status).toBe("succeeded");
    expect(bare.seen).toContain("save:after:true");

    const third = fixture();
    const resumed = recorder();
    const checkpoint = first.checkpoints.find((item) => item.nextNodeIds.includes("save"))!;
    const again = await third.app.resumeWorkflow(third.workflow, "go", { checkpoint, stepHooks: resumed.hooks });
    expect(again.status).toBe("succeeded");
    expect(resumed.seen).toEqual(expect.arrayContaining(["save:before:save_report", "save:after:true"]));
    expect(third.saves).toEqual([{ title: "Q3" }]);
  });

  it.each([undefined, false])("adds a hook's strict tool allowlist to a runner with strict=%s", (strictToolAllowlist) => {
    const base = { onToolPlan: () => undefined, ...(strictToolAllowlist === undefined ? {} : { strictToolAllowlist }) };
    const hook = { onToolPlan: () => undefined, strictToolAllowlist: true };
    expect(composeWorkflowAgentRunOptions(base, hook)).toMatchObject({ strictToolAllowlist: true });
    expect(base.strictToolAllowlist).toBe(strictToolAllowlist);
  });

  it("does not let a hook relax the runner's strict tool allowlist", () => {
    const base = { onToolPlan: () => undefined, strictToolAllowlist: true };
    const hook = { onToolPlan: () => undefined, strictToolAllowlist: false };
    expect(composeWorkflowAgentRunOptions(base, hook)).toMatchObject({ strictToolAllowlist: true });
  });

  it("ignores an inherited strict tool allowlist on hook options", () => {
    const hook = Object.assign(Object.create({ strictToolAllowlist: true }), { onToolPlan: () => undefined });
    expect(composeWorkflowAgentRunOptions({}, hook)).not.toHaveProperty("strictToolAllowlist");
  });

  it("composes listeners: the runner's runs first, then the hook's, and a hook's journal fills an empty slot", async () => {
    const order: string[] = [];
    const composed = composeWorkflowAgentRunOptions<WorkflowAgentRunOptions>(
      { onToolPlan: async () => { order.push("runner"); } },
      { onToolPlan: () => { order.push("hook"); }, onModelResponse: () => { order.push("only-hook"); } }
    );
    await composed.onToolPlan!([], {} as never);
    await composed.onModelResponse!({} as never, {} as never);
    expect(order).toEqual(["runner", "hook", "only-hook"]);
    const same = { onToolPlan: () => undefined };
    expect(composeWorkflowAgentRunOptions(same, undefined)).toBe(same);
    const update: JsonValue = { done: 1 };
    expect(reportToolProgress(update)).toBe(false);
  });
});
