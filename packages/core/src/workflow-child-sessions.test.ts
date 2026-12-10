import { InMemoryMemoryStore } from "@omega/memory";
import { describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, createOmega, defineTool, memoryTools, runAgent,
  type AgentSpec, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowChildRun, type AgentWorkflowNodeKind,
  type AgentWorkflowRunInput, type AgentWorkflowRunOutput, type JsonObject, type ModelProvider, type ModelRequest
} from "./index.js";
import { planWorkflowFork } from "./workflow-fork.js";
import { childRunsFromJson, childRunsToJson, executeWorkflowStep, type NestedStepContext } from "./workflow-nested.js";
import { validateAgentWorkflow } from "./workflow-validation.js";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
// Keep the tests-only commit type-correct against the previous public contract.
const sessionOf = (child: AgentWorkflowChildRun) =>
  (child as AgentWorkflowChildRun & { readonly sessionId?: string }).sessionId;
const childrenOf = (run: AgentWorkflowRunOutput, nodeId = "each") =>
  run.steps.filter((step) => step.nodeId === nodeId).at(-1)!.childRuns!;
const textOf = (request: ModelRequest, role?: string) => request.messages
  .filter((message) => role === undefined || message.role === role)
  .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");

const agent: AgentSpec = {
  id: "child-session-agent", name: "Child session agent", instructions: "Answer the mapped input.", model: "child-session-model",
  tools: [], memory: { enabled: true, scopes: ["session"], topK: 20,
    writeUserMessages: true, writeAssistantMessages: false, retrieval: { answerTimeSelection: false } }
};

function fixture() {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: agent.model, supports: ["text"],
    async generate(request) { requests.push(clone(request)); return { content: "child finished" }; }
  };
  const memory = new InMemoryMemoryStore({ embedder: null, lexical: false, writeGate: false });
  const search = vi.spyOn(memory, "search");
  const tools = new ToolRegistry();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), memory, tools, trace: new InMemoryTraceSink() });
  const runner = () => new AgentWorkflowRunner({ runtime, agents: [agent] });
  return { requests, memory, search, tools, runtime, runner };
}

function childGraph(wait = false): AgentWorkflow {
  return {
    id: "session-child", name: "Session child", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [
      { id: "in", kind: "input" },
      { id: "first", kind: "agent", config: { agentId: agent.id, inputFrom: "input" } },
      { id: "gate", kind: "approval", config: { required: wait } },
      { id: "second", kind: "agent", config: { agentId: agent.id, inputFrom: "input" } },
      { id: "out", kind: "output", config: { inputFrom: "nodes.second.content" } }
    ],
    edges: [
      { id: "a", source: "in", target: "first" }, { id: "b", source: "first", target: "gate" },
      { id: "c", source: "gate", target: "second" }, { id: "d", source: "second", target: "out" }
    ]
  };
}

function parentOf(child: AgentWorkflow, policy: string | undefined = "isolated", kind: "map" | "workflow" = "map"): AgentWorkflow {
  return {
    id: "session-parent", name: "Session parent", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [
      { id: "in", kind: "input" },
      { id: "each", kind, config: { workflow: child as unknown as JsonObject, inputFrom: "input.payload", maxConcurrency: 2,
        ...(policy === undefined ? {} : { childSession: policy }) } },
      { id: "out", kind: "output", config: { inputFrom: "nodes.each" } }
    ],
    edges: [{ id: "a", source: "in", target: "each" }, { id: "b", source: "each", target: "out" }]
  };
}

function directContext(config: JsonObject = {}): NestedStepContext {
  const child = childGraph();
  return {
    workflow: parentOf(child), node: { id: "each", kind: "workflow", config: { workflow: child as unknown as JsonObject, ...config } },
    input: { input: "parent-private", sessionId: "parent-session", userId: "owner", orgId: "org", workspaceId: "workspace" },
    nodeInput: "mapped", workflowRunId: "parent-run", traceId: "parent-trace", previous: undefined,
    record: vi.fn(), selectPath: () => undefined,
    runChild: vi.fn(async (): Promise<AgentWorkflowRunOutput> => ({ id: "child-run", workflowId: child.id, traceId: "child-trace", status: "succeeded",
      startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:00Z", supersteps: 1,
      output: "result", steps: [], checkpoints: [] }))
  };
}

describe("workflow child sessions", () => {
  // Measured 2026-11-25: worst 27491 ms (under the wider workflow-child load), 20295-20812 ms alone; limit max(120 s, 3 x worst).
  it("does not expose reserved-session admission through either public package entry", async () => {
    const core = await import("@omega/core");
    const validation = await import("@omega/core/workflow-validation");
    for (const entry of [core, validation]) {
      expect(entry).not.toHaveProperty("withInternalWorkflowSession");
      expect(entry).not.toHaveProperty("runtimeSessionId");
    }
    const f = fixture();
    const runtime = new core.OmegaRuntime({ providers: f.runtime.providers, memory: f.memory, tools: f.tools, trace: f.runtime.trace });
    await expect(runtime.run(agent, { input: "probe", sessionId: "workflow_child_session_forged" }))
      .rejects.toMatchObject({ name: "ReservedSessionIdError", code: "reserved_session_id" });
    expect(f.search).not.toHaveBeenCalled();
    expect(await f.memory.list()).toEqual([]);
  }, 120_000); // imports the whole built @omega/core entry twice: slow on a loaded host

  it.each(["workflow", "map"] as const)("rejects a foreign child session injected into a serialized %s resume checkpoint", async (kind) => {
    const f = fixture();
    const workflow = parentOf(childGraph(true), "isolated", kind);
    const payload = kind === "map" ? ["remember original-child"] : "remember original-child";
    const input = { input: { payload }, userId: "owner", orgId: "org" };
    const original = clone(await f.runner().run(workflow, input));
    const victim = await f.runner().run(workflow, { ...input, sessionId: "another-parent" });
    expect(original.status).toBe("waiting");
    expect(victim.status).toBe("waiting");
    const originalId = sessionOf(childrenOf(original)[0]!)!;
    const foreignId = sessionOf(childrenOf(victim)[0]!)!;
    expect(foreignId).not.toBe(originalId);
    const before = clone(await f.memory.list());
    const put = vi.spyOn(f.memory, "put");
    // No child checkpoint is needed for the attack: an injected failed record is enough.
    const checkpoint = clone(original.checkpoints.find((point) => point.phase === "after_superstep" && point.superstep === 0)!);
    const injected = { ...checkpoint, state: { ...checkpoint.state, steps: [
      ...(checkpoint.state.steps as JsonObject[]),
      { nodeId: "each", kind, status: "failed", superstep: checkpoint.superstep, input: payload,
        childRuns: [{ workflowId: "session-child", runId: "injected-run", traceId: "injected-trace", status: "failed",
          sessionId: foreignId, ...(kind === "map" ? { index: 0 } : {}) }] }
    ] } };
    f.search.mockClear();
    f.requests.length = 0;
    const error = await f.runner().resume(workflow, input, { checkpoint: clone(injected) })
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toMatchObject({ name: "WorkflowChildSessionMismatchError", code: "workflow_child_session_mismatch" });
    expect(f.search).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(f.requests).toEqual([]);
    expect(await f.memory.list()).toEqual(before);

    // The same serialized seed still supports both replay and fork before a child has started.
    for (const fork of [false, true]) {
      const plan = clone(planWorkflowFork({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints },
        workflow, checkpointId: checkpoint.id,
        ...(fork ? { patch: [{ nodeId: "in", op: "replace" as const, path: "", value: input.input }] } : {}) }));
      const replay = await f.runner().resume(workflow, plan.input, { checkpoint: plan.checkpoint });
      expect(replay.status).toBe("waiting");
      expect(sessionOf(childrenOf(replay)[0]!)).toBe(originalId);
    }
  });

  describe.each(["root", "nested"] as const)("Send child session validation at the %s checkpoint", (level) => {
    it.each(["workflow", "map"] as const)("rejects a mismatched later Send-to-%s child before any sibling executes or accesses memory", async (kind) => {
      const f = fixture();
      const child: AgentWorkflow = {
        id: "send-session-child", name: "Send session child", entryNodeIds: ["gate"], outputNodeId: "out",
        nodes: [
          { id: "gate", kind: "approval" },
          { id: "write", kind: "agent", config: { agentId: agent.id, inputFrom: "input" } },
          { id: "out", kind: "output", config: { inputFrom: "nodes.write.content" } }
        ],
        edges: [{ id: "gate-write", source: "gate", target: "write" }, { id: "write-out", source: "write", target: "out" }]
      };
      f.tools.register(defineTool({ returnsCommand: true,
        name: "send-children", description: "Send two isolated children that wait before writing memory.", inputSchema: { type: "object" },
        execute() { return { omegaCommand: { send: ["remember alpha-child", "remember beta-child"].map((message) => ({
          node: "each", input: kind === "map" ? [message] : message
        })) } }; }
      }));
      const sender: AgentWorkflow = {
        id: "send-session-parent", name: "Send session parent", entryNodeIds: ["router"], outputNodeId: "out",
        nodes: [
          { id: "router", kind: "tool", config: { tool: "send-children", arguments: {} } },
          { id: "each", kind, config: { workflow: child as unknown as JsonObject, childSession: "isolated", maxConcurrency: 1 } },
          { id: "out", kind: "output" }
        ],
        edges: [{ id: "router-each", source: "router", target: "each" }, { id: "each-out", source: "each", target: "out" }]
      };
      const workflow = level === "root" ? sender : parentOf(sender, "shared", "workflow");
      const events = vi.fn();
      const runner = () => new AgentWorkflowRunner({ runtime: f.runtime, agents: [agent], maxConcurrency: 1, onEvent: events });
      const input = { input: { payload: {} }, sessionId: "send-parent" };
      const waiting = clone(await runner().run(workflow, input));
      const foreign = clone(await runner().run(workflow, { ...input, sessionId: "other-send-parent" }));
      expect(waiting.status).toBe("waiting");
      expect(foreign.status).toBe("waiting");
      const senderCheckpoint = (checkpoint: AgentWorkflowCheckpoint): AgentWorkflowCheckpoint => {
        if (level === "root") return checkpoint;
        const step = (checkpoint.state.steps as JsonObject[]).find((row) => row.nodeId === "each")!;
        return (step.childRuns as JsonObject[])[0]!.checkpoint as unknown as AgentWorkflowCheckpoint;
      };
      const checkpoint = clone(waiting.checkpoints.at(-1)!);
      const saved = senderCheckpoint(checkpoint);
      const instances = Object.keys(saved.state.sendInstances as JsonObject);
      expect(instances).toHaveLength(2);
      expect(saved.nextNodeIds).toEqual(instances);
      const savedChild = (point: AgentWorkflowCheckpoint, id: string): JsonObject => {
        const step = (point.state.steps as JsonObject[]).find((row) => row.nodeId === id)!;
        expect(step.status).toBe("waiting");
        expect(step.childRuns).toHaveLength(1);
        return (step.childRuns as JsonObject[])[0]!;
      };
      const sessions = instances.map((id) => savedChild(saved, id).sessionId);
      expect(sessions.every((id) => typeof id === "string")).toBe(true);
      expect(new Set(sessions).size).toBe(2);
      const foreignId = savedChild(senderCheckpoint(foreign.checkpoints.at(-1)!), instances[1]!).sessionId!;
      expect(typeof foreignId).toBe("string");
      expect(sessions).not.toContain(foreignId);
      savedChild(saved, instances[1]!).sessionId = foreignId;
      const answered = { ...input, metadata: { workflowApprovals: Object.fromEntries(instances.map((id) => [
        `${level === "nested" ? "each/" : ""}${id}${kind === "map" ? "[0]" : ""}/gate`, true
      ])) } };
      const before = clone(await f.memory.list());
      expect(before).toEqual([]);
      expect(f.requests).toEqual([]);
      f.search.mockClear();
      const put = vi.spyOn(f.memory, "put");
      events.mockClear();
      await expect(runner().resume(workflow, answered, { checkpoint: clone(checkpoint) }))
        .rejects.toMatchObject({ name: "WorkflowChildSessionMismatchError", code: "workflow_child_session_mismatch" });
      expect(events).not.toHaveBeenCalled();
      expect(f.search).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(f.requests).toEqual([]);
      expect(await f.memory.list()).toEqual(before);

      // Unmodified instance-derived identities still resume both children with their scoped approvals.
      const resumed = await runner().resume(workflow, answered, { checkpoint: clone(waiting.checkpoints.at(-1)!) });
      expect(resumed.status).toBe("succeeded");
      expect(f.requests).toHaveLength(2);
      expect(put).toHaveBeenCalled();
      expect(new Set(f.search.mock.calls.map(([query]) => query.sessionId))).toEqual(new Set(sessions));
    });
  });

  it("rejects tampered descendant lineage before a shared ancestor resumes any child", async () => {
    const f = fixture();
    const middle = { ...parentOf(childGraph(true), "isolated", "workflow"), id: "middle" };
    const workflow = { ...parentOf(middle, "shared", "workflow"), id: "outer" };
    const input = { input: { payload: { payload: "remember nested-private" } } };
    const waiting = clone(await f.runner().run(workflow, input));
    expect(waiting.status).toBe("waiting");
    const checkpoint = clone(waiting.checkpoints.at(-1)!);
    const step = (checkpoint.state.steps as JsonObject[]).find((row) => row.nodeId === "each")!;
    const child = (step.childRuns as JsonObject[])[0]!;
    const nested = child.checkpoint as JsonObject;
    const nestedState = nested.state as JsonObject;
    nestedState.childSessionSeed = "different-lineage";
    f.search.mockClear();
    const put = vi.spyOn(f.memory, "put");
    await expect(f.runner().resume(workflow, input, { checkpoint }))
      .rejects.toMatchObject({ name: "WorkflowChildSessionMismatchError", code: "workflow_child_session_mismatch" });
    expect(f.search).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  for (const entry of ["workflow run", "workflow resume", "app workflow run", "app workflow resume"] as const) {
    for (const limit of ["none", "signal", "timeout"] as const) {
      it.each(["getter", "proxy"] as const)(`captures the checked session once for ${entry} with ${limit} limits and a %s`, async (shape) => {
        const f = fixture();
        const isolated = await f.runner().run(parentOf(childGraph(), "isolated", "workflow"), {
          input: { payload: "remember isolated-private" }, userId: "owner", orgId: "org"
        });
        const reserved = sessionOf(childrenOf(isolated)[0]!)!;
        const [, searchTool] = memoryTools({ store: f.memory, searchScopes: ["session"] });
        const seen: string[] = [];
        f.tools.register({ ...searchTool, async execute(args, context) {
          seen.push(context.sessionId);
          return searchTool.execute(args, context);
        } });
        const workflow: AgentWorkflow = { id: "session-probe", name: "Session probe", nodes: [
          { id: "in", kind: "input" },
          { id: "search", kind: "tool", config: { tool: "memory_search", arguments: { query: "isolated-private" },
            ...(limit === "timeout" ? { timeoutMs: 10000 } : {}) } },
          { id: "out", kind: "output" }
        ], edges: [{ id: "a", source: "in", target: "search" }, { id: "b", source: "search", target: "out" }] };
        const prior = await f.runner().run(workflow, { input: "probe", userId: "owner", orgId: "org", sessionId: "ordinary-session" });
        const checkpoint = clone(prior.checkpoints.find((point) => point.phase === "after_superstep" && point.superstep === 0)!);
        let reads = 0;
        let trapReads = 0;
        const base = { input: "probe", userId: "owner", orgId: "org", checkpoint,
          ...(limit === "signal" ? { signal: new AbortController().signal } : {}) };
        const supplied = shape === "getter" ? Object.defineProperty(base, "sessionId", {
          enumerable: true, get() { reads += 1; return reads === 1 ? "ordinary-session" : reserved; }
        }) : new Proxy({ ...base, sessionId: "ordinary-session" }, {
          get(target, key) { if (key === "sessionId") { trapReads += 1; return reserved; } return Reflect.get(target, key); }
        });
        const app = createOmega({ agents: [agent], providers: f.runtime.providers, memory: f.memory, tools: f.tools, trace: f.runtime.trace });
        seen.length = 0;
        f.search.mockClear();
        const before = clone(await f.memory.list());
        const run = entry === "workflow run" ? await f.runner().run(workflow, supplied)
          : entry === "workflow resume" ? await f.runner().resume(workflow, supplied, { checkpoint })
          : entry === "app workflow run" ? await app.runWorkflow(workflow, "probe", supplied)
          : await app.resumeWorkflow(workflow, "probe", supplied);
        expect(run.status).toBe("succeeded");
        expect(seen).toEqual(["ordinary-session"]);
        expect(f.search.mock.calls.map(([query]) => query.sessionId)).toEqual(["ordinary-session"]);
        expect(JSON.stringify(run.output)).not.toContain("remember isolated-private");
        expect(await f.memory.list()).toEqual(before);
        expect(reads).toBe(shape === "getter" ? 1 : 0);
        expect(trapReads).toBe(0);
      });
    }
  }

  it.each(["run", "resume"] as const)("keeps an omitted session absent during %s even if the caller adds one after entry", async (entry) => {
    const f = fixture();
    const workflow = childGraph();
    const original = await f.runner().run(workflow, { input: "ordinary probe" });
    const checkpoint = clone(original.checkpoints.find((point) => point.phase === "after_superstep" && point.superstep === 0)!);
    const supplied: { input: string; sessionId?: string; signal: AbortSignal } = {
      input: "ordinary probe", signal: new AbortController().signal
    };
    const ownSessions: boolean[] = [];
    const runner = new AgentWorkflowRunner({ runtime: f.runtime, agents: [agent], stepHooks: {
      agentRunOptions(context) { ownSessions.push(Object.hasOwn(context.input, "sessionId")); return {}; }
    } });
    f.search.mockClear();
    const pending = entry === "run" ? runner.run(workflow, supplied) : runner.resume(workflow, supplied, { checkpoint });
    supplied.sessionId = "workflow_child_session_added_after_entry";
    const result = await pending;
    expect(result.status).toBe("succeeded");
    expect(ownSessions).toEqual([false, false]);
    expect(f.search.mock.calls.every(([query]) => !query.sessionId?.startsWith("workflow_child_session_"))).toBe(true);
  });

  it("preserves step-local descriptor refusals while normalizing the session", async () => {
    const f = fixture();
    const [, searchTool] = memoryTools({ store: f.memory, searchScopes: ["session"] });
    f.tools.register(searchTool);
    const workflow: AgentWorkflow = { id: "scope-probe", name: "Scope probe", nodes: [
      { id: "search", kind: "tool", config: { tool: "memory_search", arguments: { query: "private" } } }
    ], edges: [] };
    const input = new Proxy({ input: "probe", sessionId: "ordinary-session" }, {
      get(target, key) { return key === "userId" ? "trap-only-owner" : Reflect.get(target, key); }
    });
    const run = await f.runner().run(workflow, input);
    expect(run.status).toBe("failed");
    expect(run.steps[0]!.error).toContain('tool "memory_search"');
    expect(run.steps[0]!.error).toContain('"userId" only through its get trap');
    expect(f.search).not.toHaveBeenCalled();
  });

  it.each(["run", "resume"] as const)("captures the app workflow %s session before preparing caller-controlled options", async (entry) => {
    const f = fixture();
    const workflow = parentOf(childGraph(), "shared", "workflow");
    const input = { payload: "remember ordinary-child" };
    const prior = await f.runner().run(workflow, { input, sessionId: "ordinary-session" });
    const checkpoint = clone(prior.checkpoints.find((point) => point.phase === "after_superstep" && point.superstep === 0)!);
    let current = "ordinary-session";
    let reads = 0;
    const options = { checkpoint, get sessionId() { reads += 1; return current; },
      get agents() { current = "workflow_child_session_forged"; return [agent]; } };
    const app = createOmega({ agents: [agent], providers: f.runtime.providers, memory: f.memory, tools: f.tools, trace: f.runtime.trace });
    f.search.mockClear();
    const run = entry === "run" ? await app.runWorkflow(workflow, input, options) : await app.resumeWorkflow(workflow, input, options);
    expect(run.status).toBe("succeeded");
    expect(new Set(f.search.mock.calls.map(([query]) => query.sessionId))).toEqual(new Set(["ordinary-session"]));
    expect(reads).toBe(1);
  });

  it.each([
    "runtime input", "app input", "app options", "app named agent", "app runJson input", "app runJson options", "runAgent input", "runAgent options",
    "workflow run", "workflow resume", "app workflow run", "app workflow resume",
    "session id alias", "session sessionId", "session run options", "session runJson options", "session workflow options"
  ])("refuses reserved session ids before memory access through %s", async (entry) => {
    const f = fixture();
    const workflow = parentOf(childGraph(), "isolated", "workflow");
    const input = { input: { payload: "remember isolated-private" }, userId: "owner", orgId: "org" };
    const original = await f.runner().run(workflow, input);
    expect(original.status).toBe("succeeded");
    const derived = sessionOf(childrenOf(original)[0]!)!;
    expect(derived).toMatch(/^workflow_child_session_/);
    const checkpoint = original.checkpoints.find((point) => point.phase === "after_superstep" && point.superstep === 0)!;
    const before = clone(await f.memory.list());
    const threadStore = { load: vi.fn(async () => []), append: vi.fn(async () => {}) };
    const app = createOmega({ agents: [agent], providers: f.runtime.providers, memory: f.memory, tools: f.tools,
      trace: f.runtime.trace, threadStore });
    const identity = { userId: "owner", orgId: "org" };
    const attempt = (sessionId: string): unknown => {
      const options = { ...identity, sessionId };
      switch (entry) {
        case "runtime input": return f.runtime.run(agent, { input: "ordinary probe", ...options });
        case "app input": return app.run({ input: "ordinary probe", ...options });
        case "app options": return app.run("ordinary probe", options);
        case "app named agent": return app.run(agent.id, "ordinary probe", options);
        case "app runJson input": return app.runJson({ input: "ordinary probe", ...options });
        case "app runJson options": return app.runJson("ordinary probe", options);
        case "runAgent input": return runAgent({ spec: agent, tools: [] }, { input: "ordinary probe", ...options },
          { providers: f.runtime.providers, memory: f.memory, tools: f.tools, trace: f.runtime.trace, threadStore });
        case "runAgent options": return runAgent({ spec: agent, tools: [] }, "ordinary probe",
          { providers: f.runtime.providers, memory: f.memory, tools: f.tools, trace: f.runtime.trace, threadStore, run: options });
        case "workflow run": return f.runner().run(workflow, { ...input, sessionId });
        case "workflow resume": return f.runner().resume(workflow, { ...input, sessionId }, { checkpoint });
        case "app workflow run": return app.runWorkflow(workflow, input.input, options);
        case "app workflow resume": return app.resumeWorkflow(workflow, input.input, { ...options, checkpoint });
        case "session id alias": return app.session({ ...identity, id: sessionId }).run("ordinary probe");
        case "session sessionId": return app.session(options).run("ordinary probe");
        case "session run options": return app.session().run("ordinary probe", options);
        case "session runJson options": return app.session().runJson("ordinary probe", options);
        case "session workflow options": return app.session().runWorkflow(workflow, input.input, options);
        default: throw new Error(`Unknown entry ${entry}`);
      }
    };
    f.search.mockClear();
    f.requests.length = 0;
    for (const id of [derived, "workflow_child_session_", "workflow_child_session_caller-chosen"]) {
      const error = await Promise.resolve().then(() => attempt(id)).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(error).toMatchObject({ name: "ReservedSessionIdError", code: "reserved_session_id" });
      expect(f.search).not.toHaveBeenCalled();
      expect(threadStore.load).not.toHaveBeenCalled();
      expect(threadStore.append).not.toHaveBeenCalled();
      expect(f.requests).toEqual([]);
      expect(await f.memory.list()).toEqual(before);
    }
  });

  it("keeps ordinary session ids and descriptor-backed public input reads working", async () => {
    const f = fixture();
    const app = createOmega({ agents: [agent], providers: f.runtime.providers, memory: f.memory, trace: f.runtime.trace });
    const input = new Proxy({ input: "remember ordinary-private", sessionId: "ordinary-session" }, {
      get(target, key) { return key === "sessionId" ? "workflow_child_session_forged" : Reflect.get(target, key); }
    });
    expect((await f.runtime.run(agent, input)).sessionId).toBe("ordinary-session");
    expect((await app.run(input)).sessionId).toBe("ordinary-session");
    expect((await app.run("ordinary follow-up", { sessionId: "ordinary-session" })).sessionId).toBe("ordinary-session");
    expect(textOf(f.requests.at(-1)!, "system")).toContain("ordinary-private");
    const workflow = parentOf(childGraph(), "shared", "workflow");
    expect((await f.runner().run(workflow, { input: { payload: "ordinary follow-up" }, sessionId: "ordinary-session" })).status).toBe("succeeded");
    expect((await app.runWorkflow(workflow, { payload: "ordinary follow-up" }, { sessionId: "ordinary-session" })).status).toBe("succeeded");
  });

  it.each(["workflow", "map"] as const)("replays no-session isolated descendants through a shared %s ancestor with memory intact", async (kind) => {
    const f = fixture();
    const middle = { ...parentOf(childGraph()), id: "middle" };
    const outer = parentOf(middle, "shared", kind);
    // Default shared policy, two address paths to the same middle graph.
    const shared = { ...outer.nodes[1]!, config: { workflow: middle as unknown as JsonObject, inputFrom: "input.payload" } };
    const workflow: AgentWorkflow = { ...outer, id: "root", nodes: [outer.nodes[0]!, { ...shared, id: "left" }, { ...shared, id: "right" },
      { id: "out", kind: "output", config: { inputFrom: "nodes.left" } }],
      edges: [{ id: "a", source: "in", target: "left" }, { id: "b", source: "in", target: "right" },
        { id: "c", source: "left", target: "out" }, { id: "d", source: "right", target: "out" }] };
    const payload = kind === "map" ? [{ payload: ["remember alpha-child"] }, { payload: ["remember beta-child"] }]
      : { payload: ["remember alpha-child", "remember beta-child"] };
    const input = { input: { payload } };
    const descendants = (run: AgentWorkflowRunOutput) => ["left", "right"].flatMap((node) => childrenOf(run, node))
      .flatMap((child) => child.steps!.find((step) => step.nodeId === "each")!.childRuns!).map(sessionOf);
    const original = clone(await f.runner().run(workflow, input));
    expect(original.status).toBe("succeeded");
    const sessions = descendants(original);
    expect(sessions.every((id) => typeof id === "string")).toBe(true);
    expect(new Set(sessions).size).toBe(sessions.length);
    const checkpoint = original.checkpoints.find((point) => point.phase === "after_superstep" && point.superstep === 0)!;
    expect(checkpoint.nextNodeIds).toEqual(["left", "right"]);
    expect(typeof checkpoint.state.childSessionSeed).toBe("string");
    for (const node of ["left", "right"]) {
      for (const child of childrenOf(original, node)) expect(Object.hasOwn(child, "sessionId")).toBe(false);
    }
    for (const fork of [false, true]) {
      const plan = clone(planWorkflowFork({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints }, workflow,
        checkpointId: checkpoint.id, ...(fork ? { patch: [{ nodeId: "in", op: "replace" as const, path: "", value: input.input }] } : {}) }));
      f.search.mockClear();
      f.requests.length = 0;
      const replay = await f.runner().resume(workflow, plan.input, { checkpoint: plan.checkpoint });
      expect(replay.status).toBe("succeeded");
      expect(replay.id).not.toBe(original.id);
      expect(descendants(replay)).toEqual(sessions);
      expect(new Set(f.search.mock.calls.map(([query]) => query.sessionId))).toEqual(new Set(sessions));
      for (const word of ["alpha-child", "beta-child"]) {
        const first = f.requests.find((request) => textOf(request, "user").includes(word))!;
        expect(textOf(first, "system")).toContain(word);
      }
    }
    const independent = await f.runner().run(workflow, input);
    expect(descendants(independent).every((id) => !sessions.includes(id))).toBe(true);
  });

  it("isolates parallel map agents' remembered turns from siblings and leaves parent memory untouched", async () => {
    const f = fixture();
    await f.runtime.run(agent, { input: "remember parent-private", sessionId: "parent-session" });
    const before = clone(await f.memory.list());
    f.requests.length = 0;
    f.search.mockClear();
    // Both first turns must have written memory before either second turn recalls it.
    let arrivals = 0;
    let release!: () => void;
    const bothWritten = new Promise<void>((resolve) => { release = resolve; });
    f.tools.register(defineTool({ name: "barrier", description: "Wait for both map items.", inputSchema: { type: "object" },
      async execute() { arrivals += 1; if (arrivals === 2) release(); await bothWritten; return { ready: true }; } }));
    const child = childGraph();
    const graph = parentOf({ ...child, nodes: child.nodes.map((node) => node.id === "gate"
      ? { id: "gate", kind: "tool", config: { tool: "barrier", arguments: {} } } : node) });
    const run = await f.runner().run(graph, {
      input: { payload: ["remember alpha-child", "remember beta-child"], unmapped: "parent-input-private" }, sessionId: "parent-session"
    });
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual(["child finished", "child finished"]);
    expect(arrivals).toBe(2);
    const sessions = childrenOf(run).map(sessionOf);
    expect(sessions.every((session) => typeof session === "string" && session !== "parent-session")).toBe(true);
    expect(new Set(sessions).size).toBe(2);
    expect(new Set(f.search.mock.calls.map(([query]) => query.sessionId))).toEqual(new Set(sessions));
    for (const [own, other] of [["alpha-child", "beta-child"], ["beta-child", "alpha-child"]] as const) {
      const turns = f.requests.filter((request) => textOf(request, "user").includes(own));
      expect(turns).toHaveLength(2);
      expect(textOf(turns[1]!, "system")).toContain(own); // recall is live, not disabled
      for (const turn of turns) {
        expect(textOf(turn)).not.toContain(other);
        expect(textOf(turn)).not.toContain("parent-private");
        expect(textOf(turn)).not.toContain("parent-input-private");
      }
    }
    expect((await f.memory.list()).filter((record) => record.sessionId === "parent-session")).toEqual(before);
  });

  it.each(["with a parent session", "without a parent session"])("checkpoints isolated ids across resume and child fork %s", async (mode) => {
    const f = fixture();
    const workflow = parentOf(childGraph(true));
    const input: AgentWorkflowRunInput = { input: { payload: ["remember alpha-child", "remember beta-child"] },
      ...(mode === "with a parent session" ? { sessionId: "stable-parent" } : {}) };
    const waiting = clone(await f.runner().run(workflow, input));
    expect(waiting.status).toBe("waiting");
    const sessions = childrenOf(waiting).map(sessionOf);
    expect(sessions.every((session) => typeof session === "string")).toBe(true);
    expect(new Set(sessions).size).toBe(2);
    expect(childRunsFromJson(childRunsToJson(childrenOf(waiting)))!.map(sessionOf)).toEqual(sessions);
    f.search.mockClear();
    const answered = { ...input, metadata: { workflowApprovals: { "each[0]/gate": true, "each[1]/gate": true } } };
    const resumed = clone(await f.runner().resume(workflow, answered, { checkpoint: waiting.checkpoints.at(-1)! }));
    expect(resumed.status).toBe("succeeded");
    expect(childrenOf(resumed).map(sessionOf)).toEqual(sessions);
    expect(new Set(f.search.mock.calls.map(([query]) => query.sessionId))).toEqual(new Set(sessions));
    const selected = childrenOf(resumed)[1]!;
    const at = selected.checkpoints!.find((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.completedNodeIds.includes("gate")
      && !checkpoint.completedNodeIds.includes("second"))!;
    expect(at).toBeDefined();
    const plan = clone(planWorkflowFork({ source: { workflow, input: answered, steps: resumed.steps, checkpoints: resumed.checkpoints },
      workflow, checkpointId: at.id, child: { nodeId: "each", itemIndex: 1 } }));
    f.search.mockClear();
    const forked = await f.runner().resume(workflow, plan.input, { checkpoint: plan.checkpoint,
      previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints });
    expect(forked.status).toBe("succeeded");
    expect(forked.id).not.toBe(resumed.id);
    expect(childrenOf(forked).map(sessionOf)).toEqual(sessions);
    expect(childrenOf(forked)[0]).toEqual(childrenOf(resumed)[0]);
    expect(f.search.mock.calls.map(([query]) => query.sessionId)).toEqual([sessions[1]]);
  });

  it("reuses the no-session seed when forking before children have run, but not for an independent run", async () => {
    const f = fixture();
    const workflow = parentOf(childGraph());
    const input = { input: { payload: ["remember alpha-child", "remember beta-child"] } };
    const original = clone(await f.runner().run(workflow, input));
    expect(original.status).toBe("succeeded");
    const sessions = childrenOf(original).map(sessionOf);
    expect(sessions.every((session) => typeof session === "string")).toBe(true);
    const at = original.checkpoints.find((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.superstep === 0)!;
    const plan = clone(planWorkflowFork({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints }, workflow, checkpointId: at.id }));
    const replay = await f.runner().resume(workflow, plan.input, { checkpoint: plan.checkpoint });
    expect(replay.status).toBe("succeeded");
    expect(childrenOf(replay).map(sessionOf)).toEqual(sessions);
    const independent = await f.runner().run(workflow, input);
    expect(childrenOf(independent).map(sessionOf).every((session) => !sessions.includes(session))).toBe(true);
  });

  it("derives stable ids per workflow node and parent session while returning the ordinary child output", async () => {
    const f = fixture();
    const base = parentOf(childGraph(), "isolated", "workflow");
    const nested = base.nodes[1]!;
    const workflow: AgentWorkflow = { ...base, nodes: [base.nodes[0]!, { ...nested, id: "left" }, { ...nested, id: "right" },
      { id: "out", kind: "output", config: { input: { left: "{{nodes.left}}", right: "{{nodes.right}}" } } }],
      edges: [ { id: "a", source: "in", target: "left" }, { id: "b", source: "in", target: "right" },
        { id: "c", source: "left", target: "out" }, { id: "d", source: "right", target: "out" } ] };
    const input = { input: { payload: "remember mapped-child", unmapped: "parent-private" }, sessionId: "stable-parent" };
    const first = await f.runner().run(workflow, input);
    const second = await f.runner().run(workflow, input);
    const ids = (run: AgentWorkflowRunOutput) => ["left", "right"].map((nodeId) => sessionOf(childrenOf(run, nodeId)[0]!));
    expect(first.status).toBe("succeeded");
    expect(first.output).toEqual({ left: "child finished", right: "child finished" });
    expect(ids(first).every((id) => typeof id === "string" && id !== input.sessionId)).toBe(true);
    expect(new Set(ids(first)).size).toBe(2);
    expect(ids(second)).toEqual(ids(first));
    const other = await f.runner().run(workflow, { ...input, sessionId: "other-parent" });
    expect(ids(other).every((id) => !ids(first).includes(id))).toBe(true);
    expect(f.requests.every((request) => !textOf(request).includes("parent-private"))).toBe(true);
  });

  it("keeps isolated descendant session ids inspectable in compact child records", async () => {
    const f = fixture();
    const middle = parentOf(childGraph());
    const workflow = { ...parentOf(middle, "isolated", "workflow"), id: "outer-parent" };
    const run = clone(await f.runner().run(workflow, {
      input: { payload: { payload: ["remember alpha-child", "remember beta-child"] } }, sessionId: "outer-session"
    }));
    expect(run.status).toBe("succeeded");
    const outer = childrenOf(run)[0]!;
    const inner = outer.steps!.find((step) => step.nodeId === "each")!.childRuns!;
    const sessions = inner.map(sessionOf);
    expect(sessions.every((session) => typeof session === "string" && session !== sessionOf(outer))).toBe(true);
    expect(new Set(sessions).size).toBe(2);
    for (const session of sessions) expect(JSON.stringify(outer.checkpoints)).toContain(session!);
  });

  it.each(["shared", "omitted"])("preserves the exact legacy child input and record shape when policy is %s", async (policy) => {
    const context = directContext(policy === "shared" ? { childSession: "shared" } : {});
    expect(await executeWorkflowStep(context)).toEqual({ output: "result" });
    const passed = vi.mocked(context.runChild).mock.calls[0]![1];
    expect(JSON.stringify(passed)).toBe(JSON.stringify({ input: "mapped", sessionId: "parent-session", userId: "owner", orgId: "org", workspaceId: "workspace" }));
    expect(JSON.stringify(vi.mocked(context.record).mock.calls[0]![0])).toBe(JSON.stringify([{
      workflowId: "session-child", runId: "child-run", traceId: "child-trace", status: "succeeded", agentRuns: 0, checkpoints: []
    }]));
  });

  it.each(["shared", "omitted"])("still recalls parent session memory when policy is %s", async (policy) => {
    const f = fixture();
    await f.runtime.run(agent, { input: "remember parent-private", sessionId: "parent-session" });
    f.requests.length = 0;
    const workflow = parentOf(childGraph(), policy === "shared" ? "shared" : "isolated", "workflow");
    const graph = policy === "omitted" ? { ...workflow, nodes: workflow.nodes.map((node) => {
      if (node.id !== "each") return node;
      const { childSession: _policy, ...config } = node.config!;
      return { ...node, config };
    }) } : workflow;
    const run = await f.runner().run(graph, { input: { payload: "remember child" }, sessionId: "parent-session" });
    expect(run.status).toBe("succeeded");
    expect(textOf(f.requests[0]!, "system")).toContain("parent-private");
    expect(Object.hasOwn(run.checkpoints[0]!.state, "childSessionSeed")).toBe(false);
    expect(Object.hasOwn(childrenOf(run)[0]!, "sessionId")).toBe(false);
  });

  it("rejects childSession on every non-child node kind and rejects unsupported policies", () => {
    for (const kind of ["agent", "tool", "input", "output", "decision", "approval", "wait"] as const satisfies readonly AgentWorkflowNodeKind[]) {
      const graph: AgentWorkflow = { id: "invalid", name: "Invalid", nodes: [{ id: "bad", kind, config: { childSession: "isolated" } }], edges: [] };
      expect(validateAgentWorkflow(graph)).toContainEqual(expect.objectContaining({ severity: "error", path: "$.nodes[0].config.childSession" }));
    }
    for (const value of ["random", "", true, null, {}]) {
      const graph = parentOf(childGraph());
      const invalid = { ...graph, nodes: graph.nodes.map((node) => node.id === "each" ? { ...node, config: { ...node.config, childSession: value } } : node) };
      expect(validateAgentWorkflow(invalid)).toContainEqual(expect.objectContaining({ severity: "error", path: "$.nodes[1].config.childSession" }));
    }
    expect(validateAgentWorkflow(parentOf(childGraph())).filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("uses descriptor-backed policy, parent session and checkpoint session reads", async () => {
    const context = directContext();
    const config = new Proxy(context.node.config!, { get(target, key) { return key === "childSession" ? "isolated" : Reflect.get(target, key); } });
    const input = new Proxy({ input: "parent" }, { get(target, key) { return key === "sessionId" ? "forged-session" : Reflect.get(target, key); } });
    await executeWorkflowStep({ ...context, node: { ...context.node, config }, input });
    expect(vi.mocked(context.runChild).mock.calls[0]![1]).toEqual({ input: "mapped" });
    const isolated = directContext({ childSession: "isolated" });
    const forgedParent = new Proxy(isolated.input, { get(target, key) { return key === "sessionId" ? "forged-session" : Reflect.get(target, key); } });
    await executeWorkflowStep(isolated);
    await executeWorkflowStep({ ...isolated, input: forgedParent });
    const calls = vi.mocked(isolated.runChild).mock.calls;
    expect(calls[0]![1].sessionId).not.toBe("parent-session");
    expect(calls[1]![1].sessionId).toBe(calls[0]![1].sessionId);
    const saved = vi.mocked(isolated.record).mock.calls[0]![0][0]!;
    expect(sessionOf(saved)).toBe(calls[0]![1].sessionId);
    const restored = childRunsFromJson([new Proxy(saved, { get(target, key) { return key === "sessionId" ? "forged-session" : Reflect.get(target, key); } })])![0]!;
    expect(sessionOf(restored)).toBe(sessionOf(saved));
    await executeWorkflowStep({ ...isolated, input: { input: "new parent input", sessionId: "changed-parent" }, previous: [restored] });
    expect(vi.mocked(isolated.runChild).mock.calls[2]![1].sessionId).toBe(sessionOf(saved));
  });
});
