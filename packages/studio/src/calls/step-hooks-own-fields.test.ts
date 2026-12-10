// No-proto-reads: Studio tags a tool call from the tool's OWN annotations only. A tool
// object (or annotations object) whose fields are only inherited, as from a polluted prototype, gets no tag.
import { expect, it, vi } from "vitest";
import type { AgentWorkflowStreamEvent, ToolDefinition } from "@omega/core";
import { studioCallStepHooks, type StudioCallHookOptions } from "./step-hooks.js";
import { runInStudioAttempt, studioApproveTool } from "../tool-approvals/attempt-scope.js";

const ctx = (tool: unknown) => ({
  workflow: { id: "w" }, workflowRunId: "r", traceId: "t", node: { id: "n", kind: "tool" },
  callId: "c1", toolName: "write_file", tool, arguments: {}
}) as never;
const tags = (events: AgentWorkflowStreamEvent[]) => events.map((event) => ((event as { metadata?: { toolCall?: { tag?: unknown } } }).metadata?.toolCall?.tag));

it("a tool node's call has no tag when the tool's annotations are only inherited", async () => {
  const events: AgentWorkflowStreamEvent[] = [];
  const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => undefined });
  const inherited = Object.create({ annotations: { destructive: true } });
  await hooks.beforeToolNode!(ctx(inherited));
  hooks.onToolNodeProgress!(ctx(inherited), 1);
  await hooks.afterToolNode!(ctx(inherited), { id: "c1", name: "write_file", ok: true, content: "ok" } as never, { arguments: {}, supplied: false });
  expect(tags(events)).toEqual([null, null, null]);
  const ownButInheritedFields = { annotations: Object.create({ destructive: true }) };
  await hooks.beforeToolNode!(ctx(ownButInheritedFields));
  expect(tags(events).at(-1)).toBeNull();
  await hooks.beforeToolNode!(ctx({ annotations: { destructive: true } }));
  expect(tags(events).at(-1)).toBe("destructive");
});

it("a model's tool call has no tag when the named tool's annotations are only inherited", async () => {
  const events: AgentWorkflowStreamEvent[] = [];
  const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => Object.create({ annotations: { readOnly: true } }) });
  const options = hooks.agentRunOptions!(ctx(undefined)) as { onToolExecutionStarted: (call: unknown) => Promise<void> };
  await options.onToolExecutionStarted({ id: "m1", name: "write_file", arguments: {} });
  expect(tags(events)).toEqual([null]);
});

it("does not take tool annotations from Object.prototype on either hook path", async () => {
  const saved = Object.getOwnPropertyDescriptor(Object.prototype, "annotations");
  const events: AgentWorkflowStreamEvent[] = [];
  let reads = 0;
  const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => ({} as ToolDefinition) });
  try {
    Object.defineProperty(Object.prototype, "annotations", { configurable: true, get() { reads += 1; throw new Error("polluted annotations"); } });
    await hooks.beforeToolNode!(ctx({}));
    const options = hooks.agentRunOptions!(ctx(undefined)) as { onToolExecutionStarted: (call: unknown) => Promise<void> };
    await options.onToolExecutionStarted({ id: "m1", name: "write_file", arguments: {} });
    await hooks.beforeToolNode!(ctx({ annotations: { destructive: true } }));
  } finally {
    if (saved === undefined) Reflect.deleteProperty(Object.prototype, "annotations");
    else Object.defineProperty(Object.prototype, "annotations", saved);
  }
  expect(tags(events)).toEqual([null, null, "destructive"]);
  expect(reads).toBe(0);
});

it.each([() => NaN, 42, () => 9_000])("ignores an inherited clock (%s) and uses Date.now", async (inheritedNow) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const events: AgentWorkflowStreamEvent[] = [];
  try {
    const options = Object.assign(Object.create({ now: inheritedNow }), {
      emit: (event: AgentWorkflowStreamEvent) => { events.push(event); }, toolOf: () => undefined
    }) as StudioCallHookOptions;
    await studioCallStepHooks(options).beforeToolNode!(ctx(undefined));
  } finally { clock.mockRestore(); }
  expect(events).toHaveLength(1);
  expect(events[0]!.timestamp).toBe("1970-01-01T00:00:01.000Z");
});

it("uses Date.now for absent or own undefined clocks without reading Object.prototype's getter", async () => {
  const saved = Object.getOwnPropertyDescriptor(Object.prototype, "now");
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const events: AgentWorkflowStreamEvent[] = [];
  let reads = 0;
  try {
    Object.defineProperty(Object.prototype, "now", { configurable: true, get() { reads += 1; throw new Error("polluted clock"); } });
    const options = { emit: (event: AgentWorkflowStreamEvent) => { events.push(event); }, toolOf: () => undefined };
    await studioCallStepHooks(options).beforeToolNode!(ctx(undefined));
    const ownUndefined = Object.defineProperty({ ...options }, "now", { value: undefined });
    await studioCallStepHooks(ownUndefined).beforeToolNode!(ctx(undefined));
  } finally {
    if (saved === undefined) Reflect.deleteProperty(Object.prototype, "now");
    else Object.defineProperty(Object.prototype, "now", saved);
    clock.mockRestore();
  }
  expect(events.map((event) => event.timestamp)).toEqual(["1970-01-01T00:00:01.000Z", "1970-01-01T00:00:01.000Z"]);
  expect(reads).toBe(0);
});

it("snapshots an own clock getter once and uses its function for timestamps and duration", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(9_000);
  const events: AgentWorkflowStreamEvent[] = [];
  let reads = 0;
  let time = 1_000;
  try {
    const hooks = studioCallStepHooks({
      emit: (event) => { events.push(event); }, toolOf: () => undefined,
      get now() { reads += 1; return () => { const current = time; time += 1_000; return current; }; }
    });
    await hooks.beforeToolNode!(ctx(undefined));
    await hooks.afterToolNode!(ctx(undefined), { id: "c1", name: "write_file", ok: true, content: "ok" } as never, { arguments: {}, supplied: false });
  } finally { clock.mockRestore(); }
  expect(events.map((event) => event.timestamp)).toEqual(["1970-01-01T00:00:02.000Z", "1970-01-01T00:00:04.000Z"]);
  expect(events[1]).toMatchObject({ metadata: { toolCall: { durationMs: 2_000 } } });
  expect(reads).toBe(1);
  expect(time).toBe(5_000);
});

it.each([
  { label: "ignores inherited", inherited: true, nodeId: "n", approval: { reviewerId: "reviewer", reason: null } },
  { label: "honors own", inherited: false, nodeId: null, approval: undefined }
])("$label independent when planning a call and recording its approval", async ({ inherited, nodeId, approval }) => {
  const events: AgentWorkflowStreamEvent[] = [];
  const observedNodes: (string | null)[] = [];
  const base = { emit: (event: AgentWorkflowStreamEvent) => { events.push(event); }, toolOf: () => undefined };
  const options: StudioCallHookOptions = inherited ? Object.assign(Object.create({ independent: true }), base) : { ...base, independent: true };
  const agent = { id: "a", name: "Agent", model: "unused", instructions: "Unused", tools: [] };
  const hooks = studioCallStepHooks(options);
  const config = await hooks.agentRunOptions!({
    workflow: { id: "w" }, workflowRunId: "r", traceId: "t", node: { id: "n", kind: "agent" }, agent
  } as never);
  const call = { id: "c1", name: "write_file", arguments: {} };
  await runInStudioAttempt({ askTool: async (ask) => {
    observedNodes.push(ask.nodeId);
    return { approved: true, reviewerId: "reviewer" };
  } }, () => undefined, async () => {
    await config!.onToolPlan!([call], {} as never);
    await studioApproveTool({ id: "approval", callId: call.id, toolName: call.name, arguments: {}, reason: "review" } as never,
      { runId: "r", traceId: "t", sessionId: "s", agent });
    await config!.onToolExecutionStarted!(call, {} as never);
  });
  expect({ nodes: observedNodes, event: events[0] }).toMatchObject({
    nodes: [nodeId], event: { metadata: { toolCall: approval === undefined ? { callId: call.id } : { callId: call.id, approval } } }
  });
  if (approval === undefined) expect(events[0]?.metadata).not.toHaveProperty("toolCall.approval");
});
