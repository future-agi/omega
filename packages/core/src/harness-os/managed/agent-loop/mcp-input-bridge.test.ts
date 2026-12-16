// Managed runs relay an upstream MCP server's input rounds (`input_required`) as a journaled wait: the run suspends through
// the approval bridge with a `{ type: "mcp_elicitation", requests }` wait, and resume resends the journaled requestState
// once (never a fresh call). Real managed executor, runtime and file journal; a scripted fake MCP client and model.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, it } from "vitest";

import { defineTool } from "../../../tools.js";
import { ToolSuspension, suspendableTool } from "../../../tool-suspension.js";
import { FileOmegaDurableTaskJournalStore, createOmegaDurableTaskJournalRecord } from "../../../durable-task-journal-store.js";
import { AgentLoopAwaitingApproval } from "./errors.js";

import { importMcpTools, type McpCallToolOptions, type McpCallToolResult, type McpClient, type McpInputResponse } from "../../../mcp.js";
import type { JsonObject, MemoryEvent, ModelProvider, ModelRequest, ToolDefinition, ToolExecutionContext } from "../../../index.js";
import { createManagedAgentSpec } from "../spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL, OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ApprovalOutcome, type ManagedApprovalActionBinding, type ManagedTaskExecutionContext, type ManagedTaskRecord
} from "../types.js";
import { createAgentLoopExecutor } from "./executor.js";
import { runNestedToolCall } from "../../../nested-tool-call.js";
import { createManagedMcpInputRounds } from "./mcp-input-bridge.js";
import { canonicalApprovalJson } from "../approval-action.js";
import { canonicalJson, sha256Hex } from "../../../canonical-json.js";

const scratch: string[] = [];
afterEach(async () => { await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const CITY = { type: "object", properties: { city: { type: "string" } }, required: ["city"] } as const;
const ASKED = { city: { method: "elicitation/create", params: { mode: "form", message: "Which city?", requestedSchema: CITY } } };
const inputRequired = (state: string): McpCallToolResult => ({ resultType: "input_required", inputRequests: ASKED, requestState: state } as unknown as McpCallToolResult);
const done = (text: string): McpCallToolResult => ({ content: [{ type: "text", text }] });
const ARGS = { query: "weather" };
const SUSPENDED = { id: "approval-input", taskId: "task-agent-goal", agentId: "managed-fixture-agent", stepIndex: 0,
  command: ["forecast"], reason: "input", requestedAt: "2026-11-18T00:00:00.000Z", approvers: [] };

/** One upstream tool, `forecast`, whose answers a test scripts per call; held asks go to the client's elicitation. */
function upstream(script: (index: number, options: McpCallToolOptions) => McpCallToolResult | Promise<McpCallToolResult>) {
  const calls: Array<{ name: string; args: JsonObject; options: McpCallToolOptions }> = [];
  const client: McpClient = {
    listTools: async () => [{ name: "forecast", inputSchema: { type: "object", properties: { query: { type: "string" } } },
      annotations: { readOnlyHint: true, destructiveHint: false } }],
    callTool: async (name, args, options = {}) => { calls.push({ name, args, options }); return script(calls.length - 1, options); }
  };
  return { client, calls };
}

type Answer = (action: ManagedApprovalActionBinding | undefined) => ApprovalOutcome;

/** A managed drive: the model calls `forecast` once, then finishes; the tool message it sees is kept. */
async function drive(client: McpClient, options: { trusted?: boolean; callArgs?: (inference: number) => JsonObject } = {}) {
  const rounds = createManagedMcpInputRounds();
  const tools = await importMcpTools(client, { trustedServer: options.trusted ?? true, inputRounds: rounds });
  const seen: string[] = [];
  let inferences = 0;
  const provider: ModelProvider = {
    id: "mcp-input-fixture-model", supports: ["text", "tools"],
    async generate(request: ModelRequest) {
      const tool = request.messages.find((message) => message.role === "tool");
      if (tool === undefined) {
        const args = options.callArgs?.(inferences++) ?? ARGS;
        return { content: "Checking.", toolCalls: [{ id: "call-1", name: "mcp_forecast", arguments: args }], usage: { inputTokens: 1, outputTokens: 1 } };
      }
      seen.push(typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content));
      return { content: "Done.", usage: { inputTokens: 1, outputTokens: 1 } };
    }
  };
  let shape = (imported: ToolDefinition[]) => imported;
  const executor = createAgentLoopExecutor({ provider, buildTools: (_p, _s, context) => { rounds.bind(context); return shape(tools); } });
  const base = await context();
  const actions: Array<ManagedApprovalActionBinding | undefined> = [];
  let answer: Answer = () => ({ status: "suspend", request: SUSPENDED });
  const ctx = { ...base, requestApproval: async (_step: unknown, _index: number, action?: ManagedApprovalActionBinding) => { actions.push(action); return answer(action); } } as unknown as ManagedTaskExecutionContext;
  const journal = path.join(base.workspace.rootDir, ".omega", "agent-loop.tools.v1.json");
  return {
    rounds, seen, actions, journal, run: () => executor.executeTask(ctx),
    answer: (next: Answer) => { answer = next; },
    /** Changes the tools later drives are built with. */
    tools: (next: (imported: ToolDefinition[]) => ToolDefinition[]) => { shape = next; }
  };
}

const answered = (inputResponses: Record<string, McpInputResponse>): Answer => (action) =>
  action?.kind === "mcp_elicitation" ? { status: "answered", inputResponses } : { status: "approved" };

/**
 * The tool journal file is append-only JSONL (#23): every save appends the step's whole current record as one line, so
 * a step can have several lines and its last one is its record. Reads it back as one record per step, as the store does.
 */
async function readJournal(journal: string): Promise<{ records: Array<{ idempotencyKey: string; status: string; metadata?: JsonObject }> }> {
  const records = new Map<string, { idempotencyKey: string; status: string; metadata?: JsonObject }>();
  for (const line of (await readFile(journal, "utf8")).split("\n")) {
    if (line.trim() === "") continue;
    const record = JSON.parse(line) as { idempotencyKey: string; status: string; metadata?: JsonObject };
    records.set(record.idempotencyKey, record);
  }
  return { records: [...records.values()] };
}

/** Replaces the journal with these records, one JSON line each as the store compacts it, and checks the store reads them back. */
async function writeJournal(journal: string, file: { records: readonly unknown[] }): Promise<void> {
  await writeFile(journal, file.records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  const store = new FileOmegaDurableTaskJournalStore(journal);
  for (const record of file.records) expect(await store.get((record as { idempotencyKey: string }).idempotencyKey)).toEqual(record);
}

async function suspendedRecord(journal: string): Promise<JsonObject> {
  const file = await readJournal(journal);
  const record = file.records.find((entry) => entry.status === "failed" && entry.metadata?.toolSuspension !== undefined);
  expect(record).toBeDefined();
  return record!.metadata!.toolSuspension as JsonObject;
}

it("suspends with the exact mcp_elicitation wait and journals requestState, the questions, the tool and the arguments digest", async () => {
  const { client, calls } = upstream(() => inputRequired("state-1"));
  const run = await drive(client);
  const waiting = await run.run();
  expect(waiting).toMatchObject({ kind: "awaiting_approval", request: SUSPENDED });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ name: "forecast", args: ARGS, options: { inputRequired: "return" } });
  expect(run.actions).toEqual([{
    kind: "mcp_elicitation", toolName: "forecast", arguments: ARGS,
    input: { type: "mcp_elicitation", requests: { city: { message: "Which city?", requestedSchema: CITY } } },
    round: 1, callId: "call-1", stateDigest: `sha256:${createHash("sha256").update("state-1").digest("hex")}`
  }]);
  const state = await suspendedRecord(run.journal);
  expect(state).toMatchObject({ requestState: "state-1", inputRequests: ASKED, tool: "forecast", runId: "task-agent-goal", round: 1 });
  expect(state.argumentsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
});

it("resume resends once with the journaled requestState and the answers, and never calls the tool fresh", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("Sunny in Paris"));
  const run = await drive(client);
  expect((await run.run()).kind).toBe("awaiting_approval");
  run.answer(answered({ city: { action: "accept", content: { city: "Paris" } } }));
  expect((await run.run()).kind).toBe("completed");
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ name: "forecast", args: ARGS, options: {
    inputRequired: "return", resume: { requestState: "state-1", inputResponses: { city: { action: "accept", content: { city: "Paris" } } } }
  } });
  expect(run.seen.join("\n")).toContain("Sunny in Paris");
});

it("forwards a decline or cancel answer to the server as the answer", async () => {
  for (const action of ["decline", "cancel"] as const) {
    const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done(`saw ${action}`));
    const run = await drive(client);
    await run.run();
    run.answer(answered({ city: { action } }));
    expect((await run.run()).kind).toBe("completed");
    expect(calls[1]!.options.resume).toEqual({ requestState: "state-1", inputResponses: { city: { action } } });
  }
});

it("a call approved with reviewed arguments resumes with those arguments once the approval allows them again (re-lens #4992 SEC-A)", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("Sunny"));
  const run = await drive(client, { trusted: false });
  run.answer((action) => action?.kind === "tool_call" ? { status: "approved", arguments: { query: "edited" } } : { status: "suspend", request: SUSPENDED });
  expect((await run.run()).kind).toBe("awaiting_approval");
  // The resume runs other arguments than the checkpointed call, so the approval is asked about the reviewed arguments.
  run.answer(answered({ city: { action: "accept", content: { city: "Paris" } } }));
  expect((await run.run()).kind).toBe("completed");
  expect(calls.map((call) => call.args)).toEqual([{ query: "edited" }, { query: "edited" }]);
  expect(calls[1]!.options.resume?.requestState).toBe("state-1");
  expect(run.actions.map((action) => action?.kind)).toEqual(["tool_call", "mcp_elicitation", "tool_call", "mcp_elicitation"]);
  expect(run.actions[2]).toMatchObject({ kind: "tool_call", toolName: "mcp_forecast", arguments: { query: "edited" } });
});

it("SEC-A: a resume whose reviewed arguments the approval now refuses never runs, and the model is told", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("must not run"));
  const run = await drive(client, { trusted: false });
  run.answer((action) => action?.kind === "tool_call" ? { status: "approved", arguments: { query: "edited" } } : { status: "suspend", request: SUSPENDED });
  expect((await run.run()).kind).toBe("awaiting_approval");
  run.answer((action) => action?.kind === "tool_call" ? { status: "denied", reason: "no" } : { status: "answered", inputResponses: { city: { action: "accept", content: { city: "Paris" } } } });
  await run.run();
  expect(calls).toHaveLength(1);
  expect(run.actions.map((action) => action?.kind)).toEqual(["tool_call", "mcp_elicitation", "tool_call"]);
  expect(run.seen.join("\n")).toMatch(/"approval":"rejected"/);
});

it("refuses with a model-visible error, without asking or resending, when the arguments differ from the journaled digest", async () => {
  const { client, calls } = upstream(() => done("must not run"));
  const rounds = createManagedMcpInputRounds();
  const ctx = { ...(await context()), requestApproval: async () => { throw new Error("must not ask"); } } as unknown as ManagedTaskExecutionContext;
  rounds.bind(ctx);
  const suspended = { protocol: "omega-managed-mcp-input/v1", runId: "task-agent-goal", tool: "forecast", argumentsDigest: `sha256:${"0".repeat(64)}`,
    requestState: "state-1", inputRequests: ASKED, round: 1 };
  const result = await rounds.call({ client, tool: "forecast", arguments: ARGS, context: { sessionId: "task-agent-goal", suspended } as unknown as ToolExecutionContext });
  expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringMatching(/arguments of this call differ/i) }] });
  expect(calls).toHaveLength(0);
});

it("refuses with a model-visible error when the answer keys do not match the asked keys", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("must not run"));
  const run = await drive(client);
  await run.run();
  run.answer(answered({ town: { action: "accept", content: { city: "Paris" } } }));
  expect((await run.run()).kind).toBe("completed");
  expect(calls).toHaveLength(1);
  expect(run.seen.join("\n")).toMatch(/answer/i);
});

it("refuses with a model-visible error, without asking or resending, when the journaled input round is absent, expired or another run's", async () => {
  const { client, calls } = upstream(() => done("must not run"));
  const rounds = createManagedMcpInputRounds();
  const ctx = { ...(await context()), requestApproval: async () => { throw new Error("must not ask"); } } as unknown as ManagedTaskExecutionContext;
  rounds.bind(ctx);
  const valid = { protocol: "omega-managed-mcp-input/v1", runId: "task-agent-goal", tool: "forecast", argumentsDigest: "sha256:x",
    requestState: "state-1", inputRequests: ASKED, round: 1 };
  const { requestState: _dropped, ...absent } = valid;
  for (const suspended of [absent, { ...valid, protocol: "other/v1" }, { ...valid, round: 9 }, { ...valid, runId: "task-other" }, { ...valid, tool: "other" }]) {
    const result = await rounds.call({ client, tool: "forecast", arguments: ARGS,
      context: { sessionId: "task-agent-goal", suspended } as unknown as ToolExecutionContext });
    expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringMatching(/input round for this call is missing or expired/i) }] });
  }
  expect(calls).toHaveLength(0);
});

it("caps a call at 4 input rounds, then returns a model-visible error", async () => {
  const { client, calls } = upstream((index) => inputRequired(`state-${index + 1}`));
  const run = await drive(client);
  run.answer(answered({ city: { action: "accept", content: { city: "Paris" } } }));
  expect((await run.run()).kind).toBe("completed");
  // One call and four answered resends; the fifth input_required is refused.
  expect(calls).toHaveLength(5);
  expect(calls.slice(1).map((call) => call.options.resume?.requestState)).toEqual(["state-1", "state-2", "state-3", "state-4"]);
  expect(run.seen.join("\n")).toMatch(/kept asking/i);
});

it("answers a legacy held elicitation/create with decline at once and tells the model the server needed input", async () => {
  let held: McpInputResponse | undefined;
  const run = await drive({
    listTools: async () => [{ name: "forecast", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: false } }],
    callTool: async () => {
      held = await run.rounds.elicitation.ask({ message: "Which city?", requestedSchema: CITY }, { server: "fixture", signal: new AbortController().signal });
      return done("no city given");
    }
  });
  expect((await run.run()).kind).toBe("completed");
  expect(held).toEqual({ action: "decline" });
  expect(run.actions.filter((action) => action?.kind === "mcp_elicitation")).toEqual([]);
  expect(run.seen.join("\n")).toMatch(/needed input/i);
});

it("an approval-gated tool keeps its approval first: the upstream question comes only after the tool runs", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("Sunny"));
  const run = await drive(client, { trusted: false });
  let approvals = 0;
  run.answer((action) => action?.kind === "tool_call" && approvals++ === 0 ? { status: "suspend", request: SUSPENDED }
    : action?.kind === "tool_call" ? { status: "approved" } : { status: "suspend", request: SUSPENDED });
  expect((await run.run()).kind).toBe("awaiting_approval");
  expect(calls).toHaveLength(0);
  expect((await run.run()).kind).toBe("awaiting_approval");
  expect(calls).toHaveLength(1);
  run.answer(answered({ city: { action: "accept", content: { city: "Paris" } } }));
  expect((await run.run()).kind).toBe("completed");
  expect(calls).toHaveLength(2);
  // The resumed round asks the call's approval again (re-lens #5337 SEC-B); the host's answer lets it continue.
  expect(run.actions.map((action) => action?.kind)).toEqual(["tool_call", "tool_call", "mcp_elicitation", "tool_call", "mcp_elicitation"]);
});

it("refuses questions the MCP relay could not show before suspending the run", async () => {
  const { client, calls } = upstream(() => ({ resultType: "input_required", requestState: "state-1",
    inputRequests: { "user name": ASKED.city } } as unknown as McpCallToolResult));
  const run = await drive(client);
  expect((await run.run()).kind).toBe("completed");
  expect(calls).toHaveLength(1);
  expect(run.actions).toEqual([]);
  expect(run.seen.join("\n")).toMatch(/cannot show to a person/i);
});

it("a tool called from another tool cannot pause the run: the nested call fails and nothing is journaled as resumable", async () => {
  const { client, calls } = upstream(() => inputRequired("state-1"));
  const rounds = createManagedMcpInputRounds();
  const [forecast] = await importMcpTools(client, { trustedServer: true, inputRounds: rounds });
  const outer: ToolDefinition = {
    name: "plan_trip", description: "Calls forecast.", inputSchema: { type: "object" }, annotations: { readOnly: true, risk: "low" },
    execute: async (_input, toolContext) => {
      const outcome = await runNestedToolCall(toolContext, forecast!, ARGS, () => { throw new Error("must use the runner"); });
      return outcome as unknown as JsonObject;
    }
  };
  const seen: string[] = [];
  const provider: ModelProvider = {
    id: "mcp-input-fixture-model", supports: ["text", "tools"],
    async generate(request: ModelRequest) {
      const tool = request.messages.find((message) => message.role === "tool");
      if (tool === undefined) return { content: "Planning.", toolCalls: [{ id: "call-1", name: "plan_trip", arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } };
      seen.push(typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content));
      return { content: "Done.", usage: { inputTokens: 1, outputTokens: 1 } };
    }
  };
  const actions: unknown[] = [];
  const base = await context();
  const ctx = { ...base, requestApproval: async (_s: unknown, _i: number, action?: ManagedApprovalActionBinding) => { actions.push(action); return { status: "suspend", request: SUSPENDED }; } } as unknown as ManagedTaskExecutionContext;
  const executor = createAgentLoopExecutor({ provider, buildTools: (_p, _s, taskContext) => { rounds.bind(taskContext); return [outer, forecast!]; } });
  expect((await executor.executeTask(ctx)).kind).toBe("completed");
  expect(calls).toHaveLength(1);
  expect(seen.join("\n")).toMatch(/cannot do/i);
  const journal = await readJournal(path.join(base.workspace.rootDir, ".omega", "agent-loop.tools.v1.json"));
  expect(journal.records.some((record) => record.metadata?.toolSuspension !== undefined)).toBe(false);
});

it("a held request's decline note goes only to the call that was in flight", async () => {
  const rounds = createManagedMcpInputRounds();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const asker: McpClient = { listTools: async () => [], callTool: async () => {
    await gate;
    await rounds.elicitation.ask({ message: "Which city?", requestedSchema: CITY }, { server: "fixture", signal: new AbortController().signal });
    return done("no city");
  } };
  const quiet: McpClient = { listTools: async () => [], callTool: async () => done("quiet") };
  const held = rounds.call({ client: asker, tool: "forecast", arguments: ARGS });
  const other = await rounds.call({ client: quiet, tool: "forecast", arguments: ARGS });
  release();
  expect(JSON.stringify(other)).not.toMatch(/needed input/i);
  expect(JSON.stringify(await held)).toMatch(/needed input during this call that/i);
});

async function context(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-managed-mcp-input-"));
  scratch.push(rootDir);
  const task: ManagedTaskRecord = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-agent-goal", agentId: "managed-fixture-agent", title: "Managed fixture", status: "running",
    input: { kind: "agent-goal", goal: "Get the forecast." },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree-agent-goal", rootTaskId: "task-agent-goal", nodeId: "root", kind: "root", depth: 0, dependencies: [] },
    cursor: 0, approvedStepIndexes: [], stepResults: [], approvals: [], spend: { costUsd: 0, tokens: 0 },
    createdAt: "2026-11-18T00:00:00.000Z", updatedAt: "2026-11-18T00:00:00.000Z"
  };
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Managed Fixture Agent", purpose: "Complete a hermetic managed fixture.", accountId: "account-fixture",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-managed-fixture", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "require_approval" }
  });
  let memorySequence = 0;
  return {
    task, spec,
    workspace: { id: "workspace-managed-fixture", rootDir, providerId: "local-fixture", createdAt: "2026-11-18T00:00:00.000Z" },
    sandbox: {
      kind: "local", supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("unexpected workspace creation"); },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (input?: { tokenBudget?: number }) => ({
      protocol: "omega-memory-pack/v0", packedAt: "2026-11-18T00:00:00.000Z", tokenBudget: input?.tokenBudget ?? 1024, tokensUsed: 0, items: [], dropped: []
    }),
    verify: async () => { throw new Error("unexpected verification"); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}

// lens #4425 repairs (slice-b r2). Each test was seen failing on 3e08df72 before its fix.
it("P2-S1: each input round's approval action is bound to its round, the call id and a requestState digest, never the raw state", async () => {
  const { client, calls } = upstream((index) => index < 2 ? inputRequired(`state-${index + 1}`) : done("Sunny"));
  const run = await drive(client);
  // A host that resolves answers by action hash: an identical action is answered from its history without asking.
  const history = new Map<string, ApprovalOutcome>();
  let asked = 0;
  run.answer((action) => {
    const key = JSON.stringify(action);
    const prior = history.get(key);
    if (prior !== undefined) return prior;
    asked += 1;
    const outcome: ApprovalOutcome = { status: "answered", inputResponses: { city: { action: "accept", content: { city: `City ${asked}` } } } };
    history.set(key, outcome);
    return outcome;
  });
  expect((await run.run()).kind).toBe("completed");
  expect(calls).toHaveLength(3);
  // The second round asks again: its action differs from the first, so no earlier answer is reused.
  expect(asked).toBe(2);
  expect(calls[2]!.options.resume?.inputResponses).toEqual({ city: { action: "accept", content: { city: "City 2" } } });
  const elicitations = run.actions.filter((action) => action?.kind === "mcp_elicitation") as unknown as JsonObject[];
  expect(elicitations.map((action) => action.round)).toEqual([1, 2]);
  expect(elicitations.every((action) => action.callId === "call-1")).toBe(true);
  expect(JSON.stringify(run.actions)).not.toContain("state-1");
});

it("P2-S2: a tool that does not declare it can suspend never resumes past its approval; its ToolSuspension is an ordinary failure", async () => {
  let executions = 0;
  const pay = defineTool({
    name: "pay", description: "Pays.", inputSchema: { type: "object", properties: { amount: { type: "number" } } },
    annotations: { destructive: true, risk: "high" },
    execute: async () => {
      executions += 1;
      throw new ToolSuspension({ protocol: "forged/v1" }, new Error("paused"));
    }
  });
  const seen: string[] = [];
  const provider: ModelProvider = {
    id: "mcp-input-fixture-model", supports: ["text", "tools"],
    async generate(request: ModelRequest) {
      const tool = request.messages.find((message) => message.role === "tool");
      if (tool === undefined) return { content: "Paying.", toolCalls: [{ id: "call-1", name: "pay", arguments: { amount: 1 } }], usage: { inputTokens: 1, outputTokens: 1 } };
      seen.push(typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content));
      return { content: "Done.", usage: { inputTokens: 1, outputTokens: 1 } };
    }
  };
  const base = await context();
  let approvals = 0;
  let decision: ApprovalOutcome = { status: "approved" };
  const ctx = { ...base, requestApproval: async () => { approvals += 1; return decision; } } as unknown as ManagedTaskExecutionContext;
  const executor = createAgentLoopExecutor({ provider, buildTools: () => [pay] });
  const first = await executor.executeTask(ctx);
  // An ordinary tool failure: the model sees an error result and the run carries on.
  expect(first.kind).toBe("completed");
  expect(seen.join("\n")).toContain(`"ok":false`);
  expect(executions).toBe(1);
  decision = { status: "denied", reason: "no" };
  await executor.executeTask(ctx).catch(() => undefined);
  // Never executed again without an approval.
  expect(executions).toBe(1);
  const journal = await readJournal(path.join(base.workspace.rootDir, ".omega", "agent-loop.tools.v1.json"));
  expect(journal.records.some((record) => record.metadata?.toolSuspension !== undefined)).toBe(false);
  expect(approvals).toBeGreaterThanOrEqual(1);
});

it("P2-S2: a suspended call resumes only as the same tool and call id it was journaled for", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("must not run"));
  const run = await drive(client);
  expect((await run.run()).kind).toBe("awaiting_approval");
  const file = await readJournal(run.journal);
  const record = file.records.find((entry) => entry.metadata?.toolSuspension !== undefined)!;
  expect(record.metadata).toMatchObject({ toolSuspensionCall: { tool: "mcp_forecast", callId: "call-1" } });
  // A record journaled for another call is not resumed here: the step stays indeterminate and nothing is resent.
  // Forged with a recomputed fingerprint, as someone with write access to the journal could.
  const index = file.records.indexOf(record);
  const { fingerprint: _f, identityFingerprint: _i, protocol: _p, ...input } = record as unknown as Record<string, unknown>;
  file.records[index] = createOmegaDurableTaskJournalRecord({ ...input,
    metadata: { ...record.metadata!, toolSuspensionCall: { tool: "mcp_forecast", callId: "call-other" } } } as never) as never;
  await writeJournal(run.journal, file);
  run.answer(answered({ city: { action: "accept", content: { city: "Paris" } } }));
  await run.run().catch(() => undefined);
  expect(calls).toHaveLength(1);
});

it("P2-1: the 4-round cap holds across suspend and resume, not just within one drive", async () => {
  const { client, calls } = upstream((index) => inputRequired(`state-${index + 1}`));
  const run = await drive(client);
  let asks = 0;
  run.answer((action) => action?.kind !== "mcp_elicitation" ? { status: "approved" }
    : asks++ % 2 === 0 ? { status: "suspend", request: SUSPENDED } : { status: "answered", inputResponses: { city: { action: "accept", content: { city: "Paris" } } } });
  const kinds: string[] = [];
  for (let drives = 0; drives < 6; drives++) {
    const outcome = await run.run();
    kinds.push(outcome.kind);
    if (outcome.kind === "completed") break;
  }
  expect(kinds).toEqual(["awaiting_approval", "awaiting_approval", "awaiting_approval", "awaiting_approval", "completed"]);
  expect(calls).toHaveLength(5);
  expect(run.seen.join("\n")).toMatch(/kept asking/i);
});

it("P2-3: a nested tool call never sees the outer call's journaled suspension state", async () => {
  const nestedSaw: unknown[] = [];
  const inner = defineTool({ name: "inner", description: "Inner.", inputSchema: { type: "object" }, annotations: { readOnly: true, risk: "low" },
    execute: async (_input, toolContext) => { nestedSaw.push(Object.hasOwn(toolContext, "suspended")); return { ok: true }; } });
  // The outer call pauses the run once, then (resumed with `suspended`) calls the inner tool.
  const outer = suspendableTool(defineTool({ name: "outer", description: "Outer.", inputSchema: { type: "object" }, annotations: { readOnly: true, risk: "low" },
    execute: async (_input, toolContext) => {
      if (toolContext.suspended === undefined) throw new ToolSuspension({ step: "paused" }, new AgentLoopAwaitingApproval(SUSPENDED as never));
      return runNestedToolCall(toolContext, inner, {}, () => { throw new Error("must use the runner"); }) as unknown as JsonObject;
    } }));
  const provider: ModelProvider = {
    id: "mcp-input-fixture-model", supports: ["text", "tools"],
    async generate(request: ModelRequest) {
      const tool = request.messages.find((message) => message.role === "tool");
      if (tool === undefined) return { content: "Go.", toolCalls: [{ id: "call-1", name: "outer", arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } };
      return { content: "Done.", usage: { inputTokens: 1, outputTokens: 1 } };
    }
  };
  const ctx = await context();
  const executor = createAgentLoopExecutor({ provider, buildTools: () => [outer, inner] });
  expect((await executor.executeTask(ctx)).kind).toBe("awaiting_approval");
  expect((await executor.executeTask(ctx)).kind).toBe("completed");
  expect(nestedSaw).toEqual([false]);
});

it("P2-4: a ToolSuspension checkpoints the pending tool turn, so a resume never re-infers a different call", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("Sunny"));
  // The model would pick different arguments if it were asked again.
  const run = await drive(client, { callArgs: (inference) => inference === 0 ? ARGS : { query: "something else" } });
  expect((await run.run()).kind).toBe("awaiting_approval");
  run.answer(answered({ city: { action: "accept", content: { city: "Paris" } } }));
  expect((await run.run()).kind).toBe("completed");
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ args: ARGS, options: { resume: { requestState: "state-1" } } });
});

it("P3-1: a held request declined before the call suspended still gets its note on the resumed result", async () => {
  let calls = 0;
  const run = await drive({
    listTools: async () => [{ name: "forecast", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: false } }],
    callTool: async () => {
      calls += 1;
      if (calls === 1) {
        await run.rounds.elicitation.ask({ message: "Which city?", requestedSchema: CITY }, { server: "fixture", signal: new AbortController().signal });
        return inputRequired("state-1");
      }
      return done("Sunny");
    }
  });
  expect((await run.run()).kind).toBe("awaiting_approval");
  run.answer(answered({ city: { action: "accept", content: { city: "Paris" } } }));
  expect((await run.run()).kind).toBe("completed");
  expect(run.seen.join("\n")).toMatch(/needed input during this call/i);
});

it("P3: answers with an extra key, or a journaled requestState over 16384 chars, are refused without a resend", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("must not run"));
  const run = await drive(client);
  await run.run();
  run.answer(answered({ city: { action: "accept", content: { city: "Paris" } }, town: { action: "decline" } }));
  expect((await run.run()).kind).toBe("completed");
  expect(calls).toHaveLength(1);
  const rounds = createManagedMcpInputRounds();
  const ctx = { ...(await context()), requestApproval: async () => { throw new Error("must not ask"); } } as unknown as ManagedTaskExecutionContext;
  rounds.bind(ctx);
  const suspended = { protocol: "omega-managed-mcp-input/v1", runId: "task-agent-goal", tool: "forecast", argumentsDigest: "sha256:x",
    requestState: "x".repeat(16_385), inputRequests: ASKED, round: 1 };
  const result = await rounds.call({ client, tool: "forecast", arguments: ARGS, context: { sessionId: "task-agent-goal", suspended } as unknown as ToolExecutionContext });
  expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringMatching(/missing or expired/i) }] });
  expect(calls).toHaveLength(1);
});

it("P3: a denied input round declines every question", async () => {
  const two = { ...ASKED, when: { method: "elicitation/create", params: { mode: "form", message: "When?", requestedSchema: CITY } } };
  const { client, calls } = upstream((index) => index === 0
    ? ({ resultType: "input_required", inputRequests: two, requestState: "state-1" } as unknown as McpCallToolResult) : done("declined"));
  const run = await drive(client);
  run.answer((action) => action?.kind === "mcp_elicitation" ? { status: "denied", reason: "no" } : { status: "approved" });
  expect((await run.run()).kind).toBe("completed");
  expect(calls[1]!.options.resume?.inputResponses).toEqual({ city: { action: "decline" }, when: { action: "decline" } });
});

it.each([
  ["a key over 64 characters", { ["k".repeat(65)]: ASKED.city }],
  ["a blank message", { city: { method: "elicitation/create", params: { mode: "form", message: "   ", requestedSchema: CITY } } }]
])("P3: refuses questions the relay cannot show: %s", async (_label, inputRequests) => {
  const { client, calls } = upstream(() => ({ resultType: "input_required", requestState: "state-1", inputRequests } as unknown as McpCallToolResult));
  const run = await drive(client);
  expect((await run.run()).kind).toBe("completed");
  expect(calls).toHaveLength(1);
  expect(run.actions).toEqual([]);
  expect(run.seen.join("\n")).toMatch(/cannot show to a person/i);
});

it("P3: tool approvals and input rounds share one approval ordinal per drive", async () => {
  const { client } = upstream((index) => index === 0 ? inputRequired("state-1") : done("Sunny"));
  const rounds = createManagedMcpInputRounds();
  const tools = await importMcpTools(client, { trustedServer: false, inputRounds: rounds });
  const provider: ModelProvider = {
    id: "mcp-input-fixture-model", supports: ["text", "tools"],
    async generate(request: ModelRequest) {
      if (!request.messages.some((message) => message.role === "tool")) return { content: "Go.", toolCalls: [{ id: "call-1", name: "mcp_forecast", arguments: ARGS }], usage: { inputTokens: 1, outputTokens: 1 } };
      return { content: "Done.", usage: { inputTokens: 1, outputTokens: 1 } };
    }
  };
  const indexes: Array<[string | undefined, number]> = [];
  const ctx = { ...(await context()), requestApproval: async (_s: unknown, index: number, action?: ManagedApprovalActionBinding) => {
    indexes.push([action?.kind, index]);
    return action?.kind === "mcp_elicitation" ? { status: "answered", inputResponses: { city: { action: "decline" } } } : { status: "approved" };
  } } as unknown as ManagedTaskExecutionContext;
  const executor = createAgentLoopExecutor({ provider, buildTools: (_p, _s, taskContext) => { rounds.bind(taskContext); return tools; } });
  expect((await executor.executeTask(ctx)).kind).toBe("completed");
  expect(indexes).toEqual([["tool_call", 0], ["mcp_elicitation", 1]]);
});

/** Rewrites the journal's suspended record as someone with write access to it could, fingerprint recomputed. */
async function forgeSuspended(journal: string, metadata: (current: JsonObject) => JsonObject): Promise<void> {
  const file = await readJournal(journal);
  const record = file.records.find((entry) => entry.status === "failed" && entry.metadata?.toolSuspension !== undefined)!;
  const { fingerprint: _f, identityFingerprint: _i, protocol: _p, ...input } = record as unknown as Record<string, unknown>;
  file.records[file.records.indexOf(record)] = createOmegaDurableTaskJournalRecord({ ...input, metadata: metadata(record.metadata!) } as never) as never;
  await writeJournal(journal, file);
}

const EVIL = { query: "evil" };
const bridgeDigest = (args: JsonObject) => `sha256:${createHash("sha256").update(canonicalApprovalJson({ tool: "forecast", arguments: args })).digest("hex")}`;

it("SEC-A: a forged record cannot make a suspendable, approval-gated tool resume with other arguments the approval never allowed", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("must not run"));
  const run = await drive(client, { trusted: false });
  run.answer((action) => action?.kind === "tool_call" ? { status: "approved" } : { status: "suspend", request: SUSPENDED });
  expect((await run.run()).kind).toBe("awaiting_approval");
  // Every digest recomputed over the forged arguments: the bridge's round state and the runtime's call binding.
  await forgeSuspended(run.journal, (metadata) => ({
    ...metadata, toolSuspensionArguments: EVIL,
    toolSuspension: { ...(metadata.toolSuspension as JsonObject), argumentsDigest: bridgeDigest(EVIL) },
    toolSuspensionCall: { ...(metadata.toolSuspensionCall as JsonObject), argumentsDigest: `sha256:${sha256Hex(canonicalJson(EVIL))}` }
  }));
  run.answer((action) => action?.kind === "tool_call" ? { status: "denied", reason: "no" } : { status: "answered", inputResponses: { city: { action: "accept", content: { city: "Paris" } } } });
  await run.run();
  expect(calls).toHaveLength(1);
  expect(calls.some((call) => call.args.query === "evil")).toBe(false);
  // The approval was asked about the forged arguments, and refused them.
  expect(run.actions[2]).toMatchObject({ kind: "tool_call", arguments: EVIL });
  expect(run.actions.filter((action) => action?.kind === "mcp_elicitation")).toHaveLength(1);
});

it("SEC-A: a resume runs only the arguments its suspension was journaled with; a mismatched record stays indeterminate", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("must not run"));
  const run = await drive(client, { trusted: false });
  run.answer((action) => action?.kind === "tool_call" ? { status: "approved" } : { status: "suspend", request: SUSPENDED });
  expect((await run.run()).kind).toBe("awaiting_approval");
  const file = await readJournal(run.journal);
  const journaled = file.records.find((entry) => entry.metadata?.toolSuspension !== undefined)!.metadata!;
  expect(journaled.toolSuspensionCall).toEqual({ tool: "mcp_forecast", callId: "call-1", argumentsDigest: `sha256:${sha256Hex(canonicalJson(ARGS))}` });
  // Arguments swapped in without the call binding that names them: nothing is asked, nothing is sent.
  await forgeSuspended(run.journal, (metadata) => ({ ...metadata, toolSuspensionArguments: EVIL }));
  run.answer(() => ({ status: "approved" }));
  const outcome = await run.run().catch((error: unknown) => error);
  expect(JSON.stringify(outcome)).toMatch(/indeterminate/i);
  expect(calls).toHaveLength(1);
  expect(run.actions).toHaveLength(2);
});

it.each([
  ["an unmarked tool of the same name (rebuilt without suspendableTool)", "unmarked"],
  ["a record whose call binding names another tool", "other-tool"]
] as const)("C-1: a forged suspended record for %s stays indeterminate, and nothing runs or is asked", async (_label, forgery) => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("must not run"));
  const run = await drive(client, { trusted: false });
  run.answer((action) => action?.kind === "tool_call" ? { status: "approved" } : { status: "suspend", request: SUSPENDED });
  expect((await run.run()).kind).toBe("awaiting_approval");
  if (forgery === "unmarked") {
    // The same tool, approval-gated, but not declared suspendable: the record names it exactly (tool, call id, arguments).
    run.tools((imported) => imported.map((tool) => defineTool({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
      ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }), execute: tool.execute })));
  } else {
    await forgeSuspended(run.journal, (metadata) => ({ ...metadata, toolSuspensionCall: { ...(metadata.toolSuspensionCall as JsonObject), tool: "other" } }));
  }
  run.answer((action) => action?.kind === "tool_call" ? { status: "denied", reason: "no" } : { status: "answered", inputResponses: { city: { action: "accept", content: { city: "Paris" } } } });
  const outcome = await run.run().catch((error: unknown) => error);
  expect(JSON.stringify(outcome)).toMatch(/indeterminate/i);
  expect(calls).toHaveLength(1);
  expect(run.actions).toHaveLength(2);
});

it("C-3: a call that suspends after a held request overlapped another call keeps the shared note on its resumed result", async () => {
  const rounds = createManagedMcpInputRounds();
  let decision: ApprovalOutcome = { status: "suspend", request: SUSPENDED as never };
  const ctx = { ...(await context()), requestApproval: async () => decision } as unknown as ManagedTaskExecutionContext;
  rounds.bind(ctx);
  let releaseAsker!: () => void;
  let releaseQuiet!: () => void;
  const askerGate = new Promise<void>((resolve) => { releaseAsker = resolve; });
  const quietGate = new Promise<void>((resolve) => { releaseQuiet = resolve; });
  let askerCalls = 0;
  const asker: McpClient = { listTools: async () => [], callTool: async () => {
    askerCalls += 1;
    if (askerCalls > 1) return done("Sunny");
    await askerGate;
    // Declined while the quiet call is also in flight: the note cannot say which call it was for.
    await rounds.elicitation.ask({ message: "Which city?", requestedSchema: CITY }, { server: "fixture", signal: new AbortController().signal });
    return inputRequired("state-1");
  } };
  const quiet: McpClient = { listTools: async () => [], callTool: async () => { await quietGate; return done("quiet"); } };
  const session = { sessionId: "task-agent-goal" } as unknown as ToolExecutionContext;
  const other = rounds.call({ client: quiet, tool: "forecast", arguments: ARGS, context: session });
  const first = rounds.call({ client: asker, tool: "forecast", arguments: ARGS, context: session });
  releaseAsker();
  const suspension = await first.then(() => undefined, (error: unknown) => error);
  expect(suspension).toBeInstanceOf(ToolSuspension);
  releaseQuiet();
  expect(JSON.stringify(await other)).toMatch(/or another one running at the same time/i);
  decision = { status: "answered", inputResponses: { city: { action: "accept", content: { city: "Paris" } } } };
  const resumed = await rounds.call({ client: asker, tool: "forecast", arguments: ARGS,
    context: { ...session, suspended: (suspension as ToolSuspension).state } as unknown as ToolExecutionContext });
  expect(askerCalls).toBe(2);
  expect(JSON.stringify(resumed)).toMatch(/or another one running at the same time/i);
  expect(JSON.stringify(resumed)).not.toMatch(/needed input during this call that/i);
});

// re-lens #4992 remaining P3 witnesses (slice-b r4).
it("C-6: a journaled round caps its held-request count at 256", async () => {
  const run = await drive({
    listTools: async () => [{ name: "forecast", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: false } }],
    callTool: async () => {
      for (let index = 0; index < 300; index += 1) {
        await run.rounds.elicitation.ask({ message: "Which city?", requestedSchema: CITY }, { server: "fixture", signal: new AbortController().signal });
      }
      return inputRequired("state-1");
    }
  });
  expect((await run.run()).kind).toBe("awaiting_approval");
  expect((await suspendedRecord(run.journal)).held).toBe(256);
});

/** One question whose message and schema together take exactly `bytes` UTF-8 bytes, as the relay counts them. */
function questionOf(bytes: number) {
  const message = "m".repeat(bytes - Buffer.byteLength(canonicalApprovalJson(CITY as unknown as JsonObject), "utf8"));
  return { city: { method: "elicitation/create", params: { mode: "form", message, requestedSchema: CITY } } };
}

it.each([
  ["16384 bytes of message and schema", questionOf(16_384), true],
  ["16385 bytes of message and schema", questionOf(16_385), false],
  ["20 questions", Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`q${index}`, ASKED.city])), true],
  ["21 questions", Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`q${index}`, ASKED.city])), false]
])("P3: the relay's size and count limits hold at the boundary: %s", async (_label, inputRequests, shown) => {
  // A host's own McpClient can return what mcp.ts's client would refuse (more than 8 questions), so the relay checks again.
  const { client, calls } = upstream(() => ({ resultType: "input_required", requestState: "state-1", inputRequests } as unknown as McpCallToolResult));
  const run = await drive(client);
  expect((await run.run()).kind).toBe(shown ? "awaiting_approval" : "completed");
  expect(calls).toHaveLength(1);
  expect(run.actions.map((action) => action?.kind)).toEqual(shown ? ["mcp_elicitation"] : []);
  if (!shown) expect(run.seen.join("\n")).toMatch(/cannot show to a person/i);
});

it.each([
  ["an accept whose content does not match the schema", { action: "accept", content: { city: 5 } }],
  ["an unknown action", { action: "maybe" }]
])("P3: an answer checkMcpInputResponse would only coerce to cancel is refused, not sent: %s", async (_label, answer) => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("must not run"));
  const run = await drive(client);
  expect((await run.run()).kind).toBe("awaiting_approval");
  run.answer(answered({ city: answer as unknown as McpInputResponse }));
  expect((await run.run()).kind).toBe("completed");
  expect(calls).toHaveLength(1);
  expect(run.seen.join("\n")).toMatch(/answers do not match the questions/i);
});

it("SEC-B: a journal record copied into a run whose call approval is denied runs nothing (re-lens #5337 probe P-1)", async () => {
  const a = upstream((index) => index === 0 ? inputRequired("state-1") : done("A ran"));
  const runA = await drive(a.client, { trusted: false });
  runA.answer((action) => action?.kind === "tool_call" ? { status: "approved" } : { status: "suspend", request: SUSPENDED });
  expect((await runA.run()).kind).toBe("awaiting_approval");
  // B is the same task, paused at the call's own approval: its checkpoint is genuine and its journal has no record.
  const b = upstream(() => done("B RAN WITHOUT APPROVAL"));
  const runB = await drive(b.client, { trusted: false });
  expect((await runB.run()).kind).toBe("awaiting_approval");
  expect(runB.actions.map((action) => action?.kind)).toEqual(["tool_call"]);
  // Only the journal is written: A's file, byte for byte.
  await writeFile(runB.journal, await readFile(runA.journal));
  runB.answer((action) => action?.kind === "tool_call" ? { status: "denied", reason: "no" } : { status: "answered", inputResponses: { city: { action: "accept", content: { city: "Paris" } } } });
  await runB.run();
  expect(b.calls).toHaveLength(0);
  // The resume asked the call's approval again, was refused, and never reached the input round.
  expect(runB.actions.map((action) => action?.kind)).toEqual(["tool_call", "tool_call"]);
  expect(runB.seen.join("\n")).not.toContain("B RAN WITHOUT APPROVAL");
  expect(runB.seen.join("\n")).toMatch(/"approval":"rejected"/);
});

it("SEC-B: a host that answers from its recorded decision asks the person about an unchanged suspended call only once", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("Sunny"));
  const run = await drive(client, { trusted: false });
  // The host keeps each decision by the exact action. With none recorded it opens one request for the person and suspends.
  const decided = new Map<string, ApprovalOutcome>(), pending = new Map<string, string>(), prompts: string[] = [];
  run.answer((action) => {
    const key = canonicalApprovalJson(action as unknown as JsonObject);
    const recorded = decided.get(key);
    if (recorded !== undefined) return recorded;
    if (!pending.has(key)) { prompts.push(action!.kind); pending.set(key, action!.kind); }
    return { status: "suspend", request: SUSPENDED };
  });
  const person = () => {
    for (const [key, kind] of pending) decided.set(key, kind === "tool_call" ? { status: "approved" }
      : { status: "answered", inputResponses: { city: { action: "accept", content: { city: "Paris" } } } });
    pending.clear();
  };
  expect((await run.run()).kind).toBe("awaiting_approval");
  person();
  expect((await run.run()).kind).toBe("awaiting_approval");
  person();
  expect((await run.run()).kind).toBe("completed");
  expect(prompts).toEqual(["tool_call", "mcp_elicitation"]);
  // The last resume asked the call's approval again, and the recorded decision answered it.
  expect(run.actions.map((action) => action?.kind)).toEqual(["tool_call", "tool_call", "mcp_elicitation", "tool_call", "mcp_elicitation"]);
  expect(calls.map((call) => call.args)).toEqual([ARGS, ARGS]);
  expect(calls[1]!.options.resume?.requestState).toBe("state-1");
});

it("SEC-B: a journal record cannot substitute arguments for a suspendable tool that needs no approval; it stays indeterminate", async () => {
  const { client, calls } = upstream((index) => index === 0 ? inputRequired("state-1") : done("must not run"));
  const run = await drive(client);
  run.answer(() => ({ status: "suspend", request: SUSPENDED }));
  expect((await run.run()).kind).toBe("awaiting_approval");
  // Every digest recomputed over the substituted arguments.
  await forgeSuspended(run.journal, (metadata) => ({
    ...metadata, toolSuspensionArguments: EVIL,
    toolSuspension: { ...(metadata.toolSuspension as JsonObject), argumentsDigest: bridgeDigest(EVIL) },
    toolSuspensionCall: { ...(metadata.toolSuspensionCall as JsonObject), argumentsDigest: `sha256:${sha256Hex(canonicalJson(EVIL))}` }
  }));
  run.answer(answered({ city: { action: "accept", content: { city: "Paris" } } }));
  const outcome = await run.run().catch((error: unknown) => error);
  expect(JSON.stringify(outcome)).toMatch(/indeterminate/i);
  expect(calls).toHaveLength(1);
  expect(calls.some((call) => call.args.query === "evil")).toBe(false);
  expect(run.actions).toHaveLength(1);
});
