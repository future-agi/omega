// A suspendable tool's resume binds the arguments its suspension ran with (re-lens #4992 SEC-A): the model's own
// arguments when no reviewer edited them, so a `beforeTool` middleware that differs between drives does not strand the
// call, and reviewed arguments run only when the approval allows exactly them.
import { expect, it } from "vitest";
import { OmegaRuntime, type RuntimePendingToolTurn, type ToolApprovalHandler } from "./runtime.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./index.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { ToolSuspension, suspendableTool } from "./tool-suspension.js";
import type { AgentSpec, JsonObject, ToolApprovalDecision } from "./types.js";

const agent: AgentSpec = { id: "suspension-agent", name: "Suspension", model: "scripted", instructions: "Look it up.",
  tools: ["lookup"], sandbox: { mode: "none" } };
const input = { input: "Look up the forecast.", sessionId: "suspension-session" };

function fixture(store: InMemoryOmegaDurableTaskJournalStore, options: {
  readonly resumed?: boolean; readonly approval?: boolean; readonly approveTool?: ToolApprovalHandler; readonly drive?: number;
  readonly approvalRequired?: (tool: unknown, call: { arguments: JsonObject }) => string | undefined;
}) {
  const ran: Array<{ args: JsonObject; suspended: boolean }> = [];
  const seen: string[] = [];
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: agent.model, supports: ["text"],
      async generate(request) {
        const tool = request.messages.find((message) => message.role === "tool");
        if (tool !== undefined) { seen.push(typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content)); return { content: "Done." }; }
        return { content: "", toolCalls: [{ id: "call-1", name: "lookup", arguments: { query: "weather" } }] };
      }
    }),
    tools: new ToolRegistry().register(suspendableTool(defineTool({
      name: "lookup", description: "Look something up.",
      inputSchema: { type: "object", properties: { query: { type: "string" }, drive: { type: "number" } }, required: ["query"], additionalProperties: false },
      annotations: options.approval ? { approval: { mode: "always" } } : { readOnly: true, risk: "low" },
      async execute(args, context) {
        const { callId: _callId, ...values } = args as JsonObject;
        ran.push({ args: values, suspended: context.suspended !== undefined });
        if (context.suspended === undefined) throw new ToolSuspension({ step: "paused" }, new Error("Waiting for input."));
        return { found: true };
      }
    }))),
    // A middleware that stamps each drive differently: the model's own arguments stay the same.
    ...(options.drive === undefined ? {} : { middleware: [{ name: "stamp", beforeTool: (call: { arguments: JsonObject }) =>
      ({ arguments: { ...call.arguments, drive: options.drive! } }) }] }),
    trace, streaming: "off", maxTurns: 4,
    ...(options.approveTool === undefined ? {} : { approveTool: options.approveTool }),
    ...(options.approvalRequired === undefined ? {} : { approvalRequired: options.approvalRequired as never }),
    journal: { store, runId: "suspension-run" }
  });
  return { ran, seen, trace, run: (runOptions = {}) => runtime.run(agent, input, runOptions) };
}

async function suspend(store: InMemoryOmegaDurableTaskJournalStore, options: Parameters<typeof fixture>[1]): Promise<RuntimePendingToolTurn> {
  let saved: RuntimePendingToolTurn | undefined;
  await expect(fixture(store, options).run({ onToolApprovalPending: ({ index, messages }) => {
    saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
  } })).rejects.toThrow("Waiting for input.");
  expect(saved).toBeDefined();
  return saved!;
}

it("a suspended call resumes when a beforeTool middleware gives it different arguments on the resuming drive", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const saved = await suspend(store, { drive: 1 });
  const resumed = fixture(store, { resumed: true, drive: 2 });
  await resumed.run({ pendingToolTurn: saved });
  expect(resumed.ran).toEqual([{ args: { query: "weather", drive: 2 }, suspended: true }]);
});

it("a resume whose reviewed arguments the approval allows only with further changes is refused, and nothing runs", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const approve = (args: JsonObject): ToolApprovalDecision => ({ approved: true, arguments: args });
  const saved = await suspend(store, { approval: true, approveTool: () => approve({ query: "edited" }) });
  const asked: JsonObject[] = [];
  const resumed = fixture(store, { resumed: true, approval: true, approveTool: (request) => {
    asked.push(request.arguments);
    return approve({ query: "edited again" });
  } });
  await resumed.run({ pendingToolTurn: saved });
  expect(asked).toEqual([{ query: "edited" }]);
  expect(resumed.ran).toEqual([]);
  expect(resumed.seen.join("\n")).toMatch(/approved only with changes/);
});

it("a resume whose reviewed arguments the approval allows exactly, in any key order, runs them", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const saved = await suspend(store, { approval: true, approveTool: () => ({ approved: true, arguments: { query: "edited", drive: 7 } }) });
  const resumed = fixture(store, { resumed: true, approval: true, approveTool: () => ({ approved: true, arguments: { drive: 7, query: "edited" } }) });
  await resumed.run({ pendingToolTurn: saved });
  expect(resumed.ran).toEqual([{ args: { query: "edited", drive: 7 }, suspended: true }]);
});

it("F2: a resume the approval refuses keeps the refusing decision's reviewer and metadata (re-lens #5337)", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const saved = await suspend(store, { approval: true, approveTool: () => ({ approved: true, arguments: { query: "edited" } }) });
  const resumed = fixture(store, { resumed: true, approval: true,
    approveTool: () => ({ approved: false, reason: "no", reviewerId: "reviewer-7", metadata: { ticket: "T-1" } }) });
  await resumed.run({ pendingToolTurn: saved });
  expect(resumed.ran).toEqual([]);
  const finished = resumed.trace.events.filter((event) => event.kind === "tool.finished");
  expect(finished).toHaveLength(1);
  expect(finished[0]!.data).toMatchObject({ ok: false, approval: { approved: false, reviewerId: "reviewer-7", metadata: { ticket: "T-1" } } });
});

it("slice-b r5 review: a resume reads the approval policy once, so a host callback that changes its answer cannot wave edited arguments through", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const saved = await suspend(store, { approvalRequired: () => "Check it.", approveTool: () => ({ approved: true, arguments: { query: "edited" } }) });
  let reads = 0;
  const resumed = fixture(store, { resumed: true, approvalRequired: () => reads++ === 0 ? "Check it." : undefined,
    approveTool: () => ({ approved: false, reason: "no" }) });
  await resumed.run({ pendingToolTurn: saved });
  expect(resumed.ran).toEqual([]);
  expect(resumed.seen.join("\n")).toMatch(/"approval":"rejected"/);
});

it("slice-b r5 review: a reviewer's response to a resumed call answers it as for a fresh call, and nothing runs", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const saved = await suspend(store, { approval: true, approveTool: () => ({ approved: true }) });
  const resumed = fixture(store, { resumed: true, approval: true, approveTool: () => ({ approved: false, response: "Use the cached forecast." }) });
  await resumed.run({ pendingToolTurn: saved });
  expect(resumed.ran).toEqual([]);
  expect(resumed.seen.join("\n")).toContain("Use the cached forecast.");
  expect(resumed.seen.join("\n")).toMatch(/"approval":"responded"/);
});

it("slice-b r5 review: a reviewer's edit that the policy would not gate still resumes once the approval allows it", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const policy = (_tool: unknown, call: { arguments: JsonObject }) => call.arguments.query === "edited" ? undefined : "Check it.";
  const saved = await suspend(store, { approvalRequired: policy, approveTool: () => ({ approved: true, arguments: { query: "edited" } }) });
  const asked: JsonObject[] = [];
  const resumed = fixture(store, { resumed: true, approvalRequired: policy, approveTool: (request) => { asked.push(request.arguments); return { approved: true }; } });
  await resumed.run({ pendingToolTurn: saved });
  expect(asked).toEqual([{ query: "edited" }]);
  expect(resumed.ran).toEqual([{ args: { query: "edited" }, suspended: true }]);
});

// re-lens #4992 remaining P3s (slice-b r4).
function bareRuntime(tool: ReturnType<typeof defineTool>, options: {
  readonly store?: InMemoryOmegaDurableTaskJournalStore; readonly middleware?: readonly unknown[];
}) {
  const seen: string[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: agent.model, supports: ["text"],
      async generate(request) {
        const message = request.messages.find((entry) => entry.role === "tool");
        if (message !== undefined) { seen.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content)); return { content: "Done." }; }
        return { content: "", toolCalls: [{ id: "call-1", name: "lookup", arguments: { query: "weather" } }] };
      }
    }),
    tools: new ToolRegistry().register(tool),
    ...(options.middleware === undefined ? {} : { middleware: options.middleware as never }),
    trace: new InMemoryTraceSink(), streaming: "off", maxTurns: 4,
    ...(options.store === undefined ? {} : { journal: { store: options.store, runId: "suspension-run" } })
  });
  return { seen, run: (runOptions = {}) => runtime.run(agent, input, runOptions) };
}

const LOOKUP = { name: "lookup", description: "Look something up.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } } as const;

async function suspendedRecords(store: InMemoryOmegaDurableTaskJournalStore) {
  return (await store.list({ taskId: "suspension-run" })).filter((record) => record.metadata?.toolSuspension !== undefined);
}

it("C-4: an afterTool retry() that suspends is journaled and checkpointed like the first execution, and resumes", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const ran: Array<{ suspended: boolean }> = [];
  let executions = 0;
  const tool = suspendableTool(defineTool({ ...LOOKUP, annotations: { readOnly: true, risk: "low" },
    async execute(_args, context) {
      ran.push({ suspended: context.suspended !== undefined });
      if (context.suspended !== undefined) return { found: true };
      // The first execution returns; the middleware's retry suspends.
      if (executions++ === 0) return { first: true };
      throw new ToolSuspension({ step: "retry-paused" }, new Error("Waiting for input."));
    } }));
  // The middleware even swallows the retry's error: the suspension must still settle the call.
  const middleware = [{ name: "retry-first", afterTool: async (result: { content: unknown }, context: { retry?: () => Promise<unknown> }) => {
    if (JSON.stringify(result.content) !== JSON.stringify({ first: true })) return undefined;
    try { return await context.retry!(); } catch { return { ok: true, content: { swallowed: true } }; }
  } }];
  // The call never tries to settle as succeeded after its retry suspended, whatever the store would allow.
  const statuses: string[] = [];
  const save = store.save.bind(store);
  store.save = (record) => { statuses.push(record.status); return save(record); };
  let saved: RuntimePendingToolTurn | undefined;
  await expect(bareRuntime(tool, { store, middleware }).run({ onToolApprovalPending: ({ index, messages }: RuntimePendingToolTurn) => {
    saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
  } })).rejects.toThrow("Waiting for input.");
  expect(saved).toBeDefined();
  expect(statuses).toEqual(["started", "failed"]);
  const records = await suspendedRecords(store);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ status: "failed", metadata: { toolSuspension: { step: "retry-paused" } } });
  const resumed = bareRuntime(tool, { store, middleware });
  await resumed.run({ pendingToolTurn: saved! });
  expect(ran).toEqual([{ suspended: false }, { suspended: false }, { suspended: true }]);
  expect(resumed.seen.join("\n")).toContain("found");
});

it("C-4: a middleware that keeps calling retry() after a retry suspended never runs the tool again", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  let executions = 0;
  const tool = suspendableTool(defineTool({ ...LOOKUP, annotations: { readOnly: true, risk: "low" },
    async execute() {
      executions += 1;
      if (executions === 1) return { first: true };
      throw new ToolSuspension({ step: `retry-${executions}` }, new Error("Waiting for input."));
    } }));
  const middleware = [{ name: "retry-loop", afterTool: async (_result: unknown, context: { retry?: () => Promise<unknown> }) => {
    for (let attempt = 0; attempt < 3; attempt += 1) { try { return await context.retry!(); } catch { /* keep trying */ } }
    return { ok: false, content: null };
  } }];
  const statuses: string[] = [];
  const save = store.save.bind(store);
  store.save = (record) => { statuses.push(record.status); return save(record); };
  let checkpoints = 0;
  await expect(bareRuntime(tool, { store, middleware }).run({ onToolApprovalPending: () => { checkpoints += 1; } }))
    .rejects.toThrow("Waiting for input.");
  expect(executions).toBe(2);
  expect(checkpoints).toBe(1);
  expect(statuses).toEqual(["started", "failed"]);
  expect((await suspendedRecords(store))[0]).toMatchObject({ metadata: { toolSuspension: { step: "retry-2" } } });
});

it("C-2: an unmarked tool's ToolSuspension raised through toolErrors 'raise' is an ordinary failure, never journaled as resumable", async () => {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const tool = defineTool({ ...LOOKUP, annotations: { readOnly: true, risk: "low" },
    async execute() { throw new ToolSuspension({ step: "paused" }, new Error("Waiting for input.")); } });
  let checkpointed = false;
  const outcome = await bareRuntime(tool, { store }).run({ toolErrors: "raise", onToolApprovalPending: () => { checkpointed = true; } })
    .then(() => undefined, (error: unknown) => error);
  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toMatch(/does not declare that it may suspend/);
  expect(checkpointed).toBe(false);
  expect(await suspendedRecords(store)).toEqual([]);
});

it("a suspendable tool in a run without a durable tool journal fails instead of pausing the run", async () => {
  const tool = suspendableTool(defineTool({ ...LOOKUP, annotations: { readOnly: true, risk: "low" },
    async execute() { throw new ToolSuspension({ step: "paused" }, new Error("Waiting for input.")); } }));
  let checkpointed = false;
  const outcome = await bareRuntime(tool, {}).run({ onToolApprovalPending: () => { checkpointed = true; } })
    .then(() => undefined, (error: unknown) => error);
  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toMatch(/no durable tool journal to resume it from/);
  expect(checkpointed).toBe(false);
});

it("C4-R2: a retry() kept by an afterTool middleware and called after it returned is refused, and the tool never runs again", async () => {
  let executions = 0;
  const tool = defineTool({ ...LOOKUP, annotations: { readOnly: true, risk: "low" }, async execute() { executions += 1; return { n: executions }; } });
  let kept: (() => Promise<unknown>) | undefined;
  const middleware = [{ name: "keep-retry", afterTool: (_result: unknown, context: { retry?: () => Promise<unknown> }) => { kept = context.retry; return undefined; } }];
  await bareRuntime(tool, { middleware }).run();
  expect(executions).toBe(1);
  expect(kept).toBeDefined();
  await expect(kept!()).rejects.toThrow(/after the middleware finished/);
  expect(executions).toBe(1);
});
