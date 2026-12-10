// A delegate's approval wait suspends durably and resumes through the parent run; a delegate keeps its own
// context across delegations in one parent thread (memoryMode "thread", the default), and "stateless" keeps none.
import { describe, expect, it, vi } from "vitest";
import { createAgentTool, InMemoryOmegaDurableTaskJournalStore, type RuntimePendingToolTurn } from "./index.js";
import { agent, runAgent } from "./framework.js";
import { NoopSandbox } from "./sandbox.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject, ModelResponse, RunOutput, ToolApprovalDecision, ToolDefinition, ToolExecutionContext } from "./types.js";

const inputSchema: JsonObject = {
  type: "object", properties: { question: { type: "string", minLength: 1 } }, required: ["question"], additionalProperties: false
};
const selectOutput = (output: RunOutput): JsonObject => JSON.parse(String(output.content)) as JsonObject;
const parentInput = { input: "Ask the specialist to file the record.", sessionId: "parent-session" };
const PENDING = "Approval pending: a reviewer has not decided yet.";

function context(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    runId: "parent-run", traceId: "parent-trace", sessionId: "parent-session",
    agent: { id: "parent", name: "Parent", model: "echo", instructions: "Call the child." },
    sandbox: new NoopSandbox(),
    remember: async () => { throw new Error("The adapter must not write parent memory."); },
    learn: async () => undefined,
    ...overrides
  };
}

/** A delegate whose `file_record` tool needs approval; `decide` stands in for a host's durable decision store. */
function approvalDelegate(childTurns: readonly (string | ModelResponse)[], decide: () => ToolApprovalDecision) {
  const filed: JsonObject[] = [];
  const child = scriptedModel({ id: "child-model", turns: [...childTurns] });
  const tool = createAgentTool({
    name: "ask_child", description: "Ask a specialist to file a record.",
    agent: agent({ id: "child", name: "Child", model: child.id, instructions: "File the record.", memory: false, tools: [{
      name: "file_record", description: "File a record.", inputSchema: { type: "object" },
      annotations: { approval: { mode: "always" } },
      // The runtime adds the call's id to the arguments a tool body receives.
      execute: (args: JsonObject) => { const { callId: _callId, ...values } = args; filed.push(values); return { filed: true }; }
    }] }),
    options: { providers: [child], autoTracing: false, approveTool: () => decide() },
    inputSchema, mapInput: (input) => String(input.question), selectOutput,
    annotations: { approval: { mode: "never" } }
  });
  return { child, tool, filed };
}

const childTurns: (string | ModelResponse)[] = [
  { toolCalls: [{ id: "file-call", name: "file_record", arguments: { record: "r-1" } }] },
  '{"answer":"filed"}'
];

function parentRun(tool: ToolDefinition, store: InMemoryOmegaDurableTaskJournalStore, turns: (string | ModelResponse)[],
  run: Record<string, unknown> = {}) {
  const parent = scriptedModel({ id: "parent-model", turns });
  const output = runAgent({ id: "parent", name: "Parent", model: parent.id, instructions: "Call the child tool.", tools: [tool] }, parentInput,
    { providers: [parent], autoTracing: false, run: { journal: { store, runId: "parent-journal-run" }, ...run } });
  return { parent, output };
}

const parentTurns = (): (string | ModelResponse)[] => [
  { toolCalls: [{ id: "child-call", name: "ask_child", arguments: { question: "File record r-1." } }] },
  "Parent finished."
];

async function suspendParent(tool: ToolDefinition, store: InMemoryOmegaDurableTaskJournalStore): Promise<RuntimePendingToolTurn> {
  let saved: RuntimePendingToolTurn | undefined;
  const { output } = parentRun(tool, store, parentTurns(), { onToolApprovalPending: ({ index, messages }: RuntimePendingToolTurn) => {
    // A host saves only index/messages, through a real JSON round trip.
    saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
  } });
  await expect(output).rejects.toThrow(PENDING);
  expect(saved).toBeDefined();
  return saved!;
}

describe("createAgentTool: HITL inside a delegated subagent", () => {
  it("a delegate's approval wait suspends the parent run, and the parent's resume carries the decision into the delegate", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    let decision: ToolApprovalDecision | undefined;
    const decide = vi.fn(() => { if (decision === undefined) throw new Error(PENDING); return decision; });
    const { child, tool, filed } = approvalDelegate(childTurns, decide);
    const saved = await suspendParent(tool, store);
    expect(filed).toEqual([]);
    expect(child.calls).toBe(1);
    decision = { approved: true };
    const { output } = parentRun(tool, store, ["Parent finished."], { pendingToolTurn: saved });
    const result = await output;
    expect(filed).toEqual([{ record: "r-1" }]);
    // The delegate resumed its own pending turn: no second dispatch of its first model turn.
    expect(child.calls).toBe(2);
    expect(result.toolResults).toEqual([expect.objectContaining({ name: "ask_child", ok: true, content: { answer: "filed" } })]);
    expect(result.content).toBe("Parent finished.");
  });

  it("a delegate's refusal on resume is the delegate's own answer, and its tool never runs", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    let decision: ToolApprovalDecision | undefined;
    const { child, tool, filed } = approvalDelegate([childTurns[0]!, '{"answer":"not filed"}'], () => {
      if (decision === undefined) throw new Error(PENDING); return decision;
    });
    const saved = await suspendParent(tool, store);
    decision = { approved: false, reason: "Not this record." };
    const result = await parentRun(tool, store, ["Parent finished."], { pendingToolTurn: saved }).output;
    expect(filed).toEqual([]);
    expect(child.calls).toBe(2);
    expect(JSON.stringify(child.requests[1]?.messages)).toContain("Not this record.");
    expect(result.toolResults[0]).toMatchObject({ ok: true, content: { answer: "not filed" } });
  });

  it("a suspended delegate resumes after a process restart from the parent's journal and checkpoint alone", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const first = approvalDelegate(childTurns, () => { throw new Error(PENDING); });
    const saved = await suspendParent(first.tool, store);
    // A new process: fresh tool, child model and parent objects; only the journal store and the checkpoint JSON survive.
    const second = approvalDelegate(['{"answer":"filed"}'], () => ({ approved: true }));
    const result = await parentRun(second.tool, store, ["Parent finished."], { pendingToolTurn: saved }).output;
    expect(first.filed).toEqual([]);
    expect(second.filed).toEqual([{ record: "r-1" }]);
    expect(second.child.calls).toBe(1);
    expect(second.child.requests[0]?.messages.some((message) => message.role === "tool")).toBe(true);
    expect(result.toolResults[0]).toMatchObject({ ok: true, content: { answer: "filed" } });
  });

  it("control: a delegate's approval wait in a parent run without a journal stays a failed call", async () => {
    const { tool, filed } = approvalDelegate(childTurns, () => { throw new Error(PENDING); });
    const parent = scriptedModel({ id: "parent-model", turns: parentTurns() });
    const result = await runAgent({ id: "parent", name: "Parent", model: parent.id, instructions: "Call the child tool.", tools: [tool] }, parentInput,
      { providers: [parent], autoTracing: false });
    expect(filed).toEqual([]);
    expect(result.toolResults[0]).toMatchObject({ ok: false, content: null, error: "Agent tool failed." });
    expect(result.content).toBe("Parent finished.");
  });

  it("control: stateless mode never suspends, so a delegate's approval wait is a failed call even with a journal", async () => {
    const child = scriptedModel({ id: "child-model", turns: [...childTurns] });
    const tool = createAgentTool({
      name: "ask_child", description: "Ask a specialist to file a record.",
      agent: agent({ id: "child", name: "Child", model: child.id, instructions: "File the record.", memory: false, tools: [{
        name: "file_record", description: "File a record.", inputSchema: { type: "object" },
        annotations: { approval: { mode: "always" } }, execute: () => ({ filed: true })
      }] }),
      options: { providers: [child], autoTracing: false, approveTool: () => { throw new Error(PENDING); } },
      inputSchema, mapInput: (input) => String(input.question), selectOutput,
      annotations: { approval: { mode: "never" } }, memoryMode: "stateless"
    });
    const result = await parentRun(tool, new InMemoryOmegaDurableTaskJournalStore(), parentTurns()).output;
    expect(result.toolResults[0]).toMatchObject({ ok: false, content: null, error: "Agent tool failed." });
  });

  it("a resume state this tool did not write fails closed before the child runs", async () => {
    const { child, tool } = approvalDelegate(childTurns, () => ({ approved: true }));
    await expect(tool.execute({ question: "File record r-1." }, context({ suspended: { protocol: "other", sessionId: "s" } })))
      .rejects.toThrow("Agent tool failed.");
    expect(child.calls).toBe(0);
  });
});

describe("createAgentTool: per-delegate memory mode", () => {
  function echoDelegate(memoryMode?: "invocation" | "thread" | "stateless") {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":"one"}', '{"answer":"two"}', '{"answer":"three"}'] });
    const tool = createAgentTool({
      name: "ask_child", description: "Ask a specialist.",
      agent: agent({ id: "child", name: "Child", model: child.id, instructions: "Answer.", memory: false, tools: [] }),
      options: { providers: [child], autoTracing: false },
      inputSchema, mapInput: (input) => String(input.question), selectOutput,
      ...(memoryMode === undefined ? {} : { memoryMode })
    } as Parameters<typeof createAgentTool>[0]);
    return { child, tool };
  }
  const visible = (child: ReturnType<typeof scriptedModel>, index: number) =>
    child.requests[index]?.messages.filter((message) => message.role !== "system").map((message) => [message.role, message.content]);

  it("thread mode, the default, keeps a delegate's context across two delegations in one parent thread; stateless does not", async () => {
    const threaded = echoDelegate();
    await threaded.tool.execute({ question: "First question." }, context());
    await threaded.tool.execute({ question: "Second question." }, context());
    expect(visible(threaded.child, 1)).toEqual([
      ["user", "First question."], ["assistant", '{"answer":"one"}'], ["user", "Second question."]
    ]);
    // Another parent thread starts its own delegate thread.
    await threaded.tool.execute({ question: "Other thread." }, context({ sessionId: "other-session" }));
    expect(visible(threaded.child, 2)).toEqual([["user", "Other thread."]]);

    const stateless = echoDelegate("stateless");
    await stateless.tool.execute({ question: "First question." }, context());
    await stateless.tool.execute({ question: "Second question." }, context());
    expect(visible(stateless.child, 1)).toEqual([["user", "Second question."]]);
  });

  it("control: invocation mode starts every delegation without the earlier ones", async () => {
    const { child, tool } = echoDelegate("invocation");
    await tool.execute({ question: "First question." }, context());
    await tool.execute({ question: "Second question." }, context());
    expect(visible(child, 1)).toEqual([["user", "Second question."]]);
  });

  it("an unknown memoryMode throws when the tool is created", () => {
    expect(() => echoDelegate("forever" as "thread")).toThrow(TypeError);
  });
});
