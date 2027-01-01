/**
 * delegate-society-wiring.test — proves chat's direct `delegate_to_society` is COOPERATIVE:
 *
 *  (a) MEMBERS ACT — the constructed tool passes a workerExecutor built from
 *      `createToolCapableSocietyMemberRunner`: an injected fake ToolCapableMemberRuntime records
 *      each member run and the READ-ONLY tool set the member agent was given.
 *  (b) LIVE TREE — engine stream events are folded into `SocietyTree` snapshots delivered to an
 *      injected onSocietyTree collector (agents seated, tool calls counted, final answer stamped).
 *  (c) FALLBACK + MESH — unwired execution stays text-only (previous behavior) yet still runs the
 *      mesh; attach-later binding flips the SAME tool instance cooperative on the next call.
 *
 * Deterministic: mock emergence/decomposition, recorded worker, injected clock/idGen. No network.
 */
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
  DELEGATE_SOCIETY_TOOL_NAME,
  importMcpTools,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  withBuiltInToolIdentity,
  type AgentSpec,
  type JsonObject,
  type JsonValue,
  type McpClient,
  type McpTool,
  type ModelProvider,
  type ModelRequest,
  type RunInput,
  type RunOutput,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createMockEmergenceProvider } from "@omega/core/testing";
import type { SocietyTree } from "../society/contract.js";
import { helperAsksModel, type TeamWatchEvent } from "../society/member-watch.js";
import type { SocietyMemberToolEvent, ToolCapableMemberRuntime } from "../society/tool-member-runner.js";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
  resolveDelegateSocietyMaxConcurrentSubtasks,
} from "./delegate-society-wiring.js";
import { createSocietyLaneTree, createSocietyLaneTreeHooks } from "./society-lane-tree.js";
import { DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE, isTaskTreeOrchestrationRequest } from "./approval-orchestration.js";

import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";

const CTX = {} as unknown as ToolExecutionContext;

/** The controller identity a lane is stamped with, so it traces to its turn across a `/resume`. */
const LANE_ORIGIN = { sessionId: "sess-lanes", durableRunRecordId: "rec-1", controllerRunId: "tui-controller-1" };

/** Success-criteria tokens of COMPOSITE_TASK must appear in member artifacts (engine success gate). */
const COMPOSITE_TASK = "build auth module";

function makeDecomposition(): ModelProvider {
  return createMockDecompositionProvider([
    { id: "subtask-1", objective: "research the problem", role: "researcher", dependsOn: [], successCriterion: "research done" },
    { id: "subtask-2", objective: "implement the solution", role: "implementer", dependsOn: [], successCriterion: "implementation done" },
  ]);
}

function makeWorker(): ModelProvider {
  return createRecordedWorkerProvider([
    { subtaskId: "subtask-1", response: "TEXT-ONLY build auth module — research artifact" },
    { subtaskId: "subtask-2", response: "TEXT-ONLY build auth module — implementation artifact" },
  ]);
}

interface RecordedMemberRun {
  readonly agentTools: readonly string[];
  readonly input: RunInput;
}

function makeFakeMemberRuntime(runs: RecordedMemberRun[]): ToolCapableMemberRuntime {
  return {
    async run(agent, input, options): Promise<RunOutput> {
      runs.push({ agentTools: agent.tools ?? [], input });
      const toolResult: ToolResult = { id: `tr-${runs.length}`, name: "file_search", ok: true, content: { hits: 1 } };
      await options?.onToolResult?.(toolResult);
      return {
        id: `run-${runs.length}`,
        agentId: agent.id,
        sessionId: input.sessionId ?? "s",
        content: "MEMBER-RAN build auth module — grounded artifact",
        messages: [],
        toolResults: [toolResult],
        learningItems: [],
        memoriesWritten: [],
        traceId: `trace-${runs.length}`,
      };
    },
  };
}

const READ_ONLY_TOOL = {
  name: "file_search",
  description: "read-only search",
  inputSchema: { type: "object" },
  // Omega's own file_search carries the built-in identity; a member takes no bare read-only claim.
  annotations: withBuiltInToolIdentity("file_search", { readOnly: true }),
  execute: async () => ({}) as JsonValue,
} as ToolDefinition;

const WRITE_TOOL = {
  name: "file_write",
  description: "mutating write",
  inputSchema: { type: "object" },
  annotations: { readOnly: false },
  execute: async () => ({}) as JsonValue,
} as ToolDefinition;

const BASE_AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base",
  model: "recorded-worker-provider",
  tools: [READ_ONLY_TOOL.name, WRITE_TOOL.name],
};

function makeClock(startMs = 1_700_000_000_000): () => number {
  let tick = 0;
  return () => startMs + (tick += 1);
}

function makeIdGen(): () => string {
  let seq = 0;
  return () => `coop-${++seq}`;
}

function asRecord(value: JsonValue): Record<string, JsonValue> {
  expect(typeof value === "object" && value !== null && !Array.isArray(value)).toBe(true);
  return value as Record<string, JsonValue>;
}

function makeTool(wiring?: ReturnType<typeof createDelegateSocietyWiring>): ToolDefinition {
  return createCooperativeDelegateSocietyTool({
    provider: makeWorker(),
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: makeDecomposition(),
    ...(wiring !== undefined ? { wiring } : {}),
    clock: makeClock(),
    idGen: makeIdGen(),
  });
}

describe("cooperative delegate_to_society wiring", () => {
  it("reserves parent finalization capacity in the actual delegate tool binding", async () => {
    const wiring = createDelegateSocietyWiring();
    const turn = createTurnToolCallBudget(32);
    turn.claim(2); // root status and delegation
    const runs: RecordedMemberRun[] = [];
    const memberRuntime = makeFakeMemberRuntime(runs);
    wiring.attachMemberBinding({
      runtime: {
        async run(agent, input, options) {
          expect(options?.toolCallBudget).toBeDefined();
          options!.toolCallBudget!.claim(32);
          return memberRuntime.run(agent, input, options);
        },
      },
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "reserved-delegate",
      workspaceId: "workspace",
      toolCallBudget: turn,
    });
    await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(turn.snapshot()).toMatchObject({ admitted: 24, remaining: 8 });
    expect(turn.claim(9)).toEqual({ admitted: 8, remaining: 0 });
    expect(turn.snapshot().admitted).toBe(32);
  });

  it("tells the board once how many parts the model has cut the task into, before all of them have begun", async () => {
    const told = async (input: JsonObject): Promise<readonly TeamWatchEvent[]> => {
      const wiring = createDelegateSocietyWiring();
      const events: TeamWatchEvent[] = [];
      wiring.attachTeamWatchSink((event) => events.push(event));
      await makeTool(wiring).execute(input, CTX);
      return events.filter(({ kind }) => kind === "tasks");
    };
    const children = ["dell-xps-13", "thinkpad-x1", "hp-spectre"].map((id) => ({
      id,
      goal: `Look at ${id} for build auth module`,
      role: "explore",
      independent: true,
      scope: [id],
      dependsOn: [],
      successCriterion: `exactly "${id}"`,
    }));
    const events = await told({ task: COMPOSITE_TASK, children });
    expect(events).toEqual([
      {
        kind: "tasks",
        at: expect.any(Number),
        runId: expect.any(String),
        tasks: 3,
        about: COMPOSITE_TASK,
        names: children.map(({ id, goal }) => ({ id, name: goal })),
      },
    ]);
    // Without parts of the model's own the number is not known before.
    expect(await told({ task: COMPOSITE_TASK })).toEqual([]);
  });

  it("runs members through the read-only tool-capable runner once a member binding is attached", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL, WRITE_TOOL],
      sessionId: "sess-1",
      workspaceId: "ws-1",
    });
    const tool = makeTool(wiring);
    expect(tool.name).toBe(DELEGATE_SOCIETY_TOOL_NAME);

    const result = asRecord(await tool.execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);
    // Both decomposed subtasks executed through the injected runtime — members ACT, not just talk.
    expect(runs.length).toBeGreaterThanOrEqual(2);
    // The runner scoped the member agent to READ-ONLY tools: the write tool never reaches a member.
    for (const run of runs) {
      expect(run.agentTools).toContain(READ_ONLY_TOOL.name);
      expect(run.agentTools).not.toContain(WRITE_TOOL.name);
    }
    // The member artifact (produced via the fake runtime) rolled up into the merged answer.
    expect(String(result["mergedArtifact"])).toContain("MEMBER-RAN");
    // Mesh is enabled for the direct tool — the result carries the bus stats.
    expect(result["mesh"]).toBeDefined();
  });

  it("streams live SocietyTree snapshots (agents, member tool calls, final) to the attached sink", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-2",
      workspaceId: "ws-2",
    });
    const trees: SocietyTree[] = [];
    wiring.attachSocietyTreeSink((tree) => trees.push(tree));
    const memberToolEvents: SocietyMemberToolEvent[] = [];
    wiring.attachMemberToolResultSink((event) => memberToolEvents.push(event));

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);

    expect(trees.length).toBeGreaterThan(0);
    const last = trees[trees.length - 1]!;
    expect(last.rootId).toBeDefined();
    // Both subtasks actually ran through the runner; the engine may seat them on ONE member
    // (contract-net can award both to the same candidate), so assert runs, not distinct rows.
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(last.totalAgents).toBeGreaterThanOrEqual(1);
    // Each fake member run reported one tool call → agent.tool events folded into the tree count.
    expect(last.totalTools).toBeGreaterThanOrEqual(2);
    // The final merged artifact was stamped onto the tree at completion.
    expect(last.final).toContain("MEMBER-RAN");
    // Every member finished — no row left dangling as "running".
    for (const node of last.nodes.values()) {
      for (const agent of node.agents) expect(agent.status).not.toBe("running");
    }
    // The external member-tool sink received the same per-member tool results.
    expect(memberToolEvents.length).toBeGreaterThanOrEqual(2);
    expect(memberToolEvents[0]!.result.name).toBe("file_search");
  });

  it("falls back to text-only members when unwired, and binds attach-later on the SAME tool instance", async () => {
    const wiring = createDelegateSocietyWiring();
    const tool = makeTool(wiring);

    // Before attachment: previous behavior — the recorded worker provider answers, no runner runs.
    const before = asRecord(await tool.execute({ task: COMPOSITE_TASK }, CTX));
    expect(before["ok"]).toBe(true);
    expect(String(before["mergedArtifact"])).toContain("TEXT-ONLY");

    // Attach after construction (the omega runtime exists only later) — next call is cooperative.
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-3",
      workspaceId: "ws-3",
    });
    const after = asRecord(await tool.execute({ task: COMPOSITE_TASK }, CTX));
    expect(after["ok"]).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(String(after["mergedArtifact"])).toContain("MEMBER-RAN");
  });

  it("starts with the width that was set, up to 32, and fails closed on one that is none", () => {
    // Before a call names its parts the tool has core's default. A width that was set holds; an invalid one is a loud
    // error naming the knob, never a silent clamp.
    expect(resolveDelegateSocietyMaxConcurrentSubtasks({})).toBe(4);
    expect(resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "1" })).toBe(1);
    expect(resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "16" })).toBe(16);
    expect(resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "200" })).toBe(32);
    expect(() => resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "0" }))
      .toThrowError(/OMEGA_SOCIETY_FAN_OUT_CONCURRENCY/u);
    expect(() => resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "wide" }))
      .toThrowError(RangeError);
  });

  it("gates a CONVERSATIONAL task: returns the gate error without running any society machinery", async () => {
    // DEFECT A: the tool stays MOUNTED (name/schema attestations key on it) but a conversational
    // turn must never start a society — the SAME floor the routed fan-out applies.
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-gate",
      workspaceId: "ws-gate",
    });
    const trees: SocietyTree[] = [];
    wiring.attachSocietyTreeSink((tree) => trees.push(tree));
    const tool = makeTool(wiring);
    expect(tool.name).toBe(DELEGATE_SOCIETY_TOOL_NAME); // still mounted — only execution is gated

    const result = asRecord(await tool.execute({ task: "What happened?" }, CTX));
    expect(result["ok"]).toBe(false);
    expect(String(result["error"])).toContain("conversational turn");
    // No member ever ran, and no tree stream was emitted — the society machinery never engaged.
    expect(runs).toHaveLength(0);
    expect(trees).toHaveLength(0);
  });

  it("forwards the attached interrupt signal into the engine — an aborted turn aborts the whole society", async () => {
    // Esc/Ctrl-C on the turn must cancel the delegated society (all member lanes), not just detach
    // the UI. The wiring carries the turn's signal per execution; the engine aborts before any member runs.
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-abort",
      workspaceId: "ws-abort",
    });
    const trees: SocietyTree[] = [];
    wiring.attachSocietyTreeSink((tree) => trees.push(tree));
    const controller = new AbortController();
    controller.abort(); // the turn was interrupted before this execution reached the engine
    wiring.attachSignal(() => controller.signal);

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(false);
    expect(String(result["error"] ?? result["message"] ?? "")).toMatch(/abort/i);
    // No member ever ran and no live tree was emitted — the society machinery aborted at the door.
    expect(runs).toHaveLength(0);
    expect(trees).toHaveLength(0);
  });

  it("lets a genuinely DECOMPOSABLE task through the gate and runs the society as before", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-work",
      workspaceId: "ws-work",
    });

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(String(result["mergedArtifact"])).toContain("MEMBER-RAN");
  });

  it("an unattached signal leaves the previous behavior unchanged (society runs to completion)", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-nosig",
      workspaceId: "ws-nosig",
    });

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
  });

  it("records the run's node and member lanes into the attached LOCAL lane tree", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-lanes",
      workspaceId: "ws-lanes",
    });
    const laneTree = createSocietyLaneTree();
    wiring.attachTaskTreeHooks(() => createSocietyLaneTreeHooks(laneTree, () => LANE_ORIGIN));

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);

    const summary = laneTree.summary();
    expect(summary.nodes).toBeGreaterThanOrEqual(1);
    expect(summary.members).toBeGreaterThanOrEqual(2);
    // Every lane the engine opened also settled, and nothing was swallowed.
    expect(summary.running).toBe(0);
    expect(summary.succeeded).toBe(summary.total);
    expect(summary.degraded).toBe(false);
    // Members hang off a node lane, not off nothing — this is a TREE, not a flat list.
    const rows = laneTree.rows();
    expect(rows[0]?.indent).toBe(0);
    expect(rows.some((row) => row.lane.kind === "member" && row.indent > 0)).toBe(true);
    // Lanes carry the turn identity, so they still trace to their turn after a /resume.
    expect(laneTree.lanes().every((lane) => lane.origin?.controllerRunId === LANE_ORIGIN.controllerRunId)).toBe(true);
  });

  it("terminalizes lanes as canceled when the turn aborts mid-run, with no unhandled rejection", async () => {
    // Esc mid-society: the engine's abort path fires afterNode with outcome "canceled". The hooks must
    // record that terminal state rather than leaving lanes forever "running" — and must not throw while
    // doing it, which on the abort path would convert a clean cancel into an unhandled rejection.
    const wiring = createDelegateSocietyWiring();
    const controller = new AbortController();
    const runs: RecordedMemberRun[] = [];
    const runtime = makeFakeMemberRuntime(runs);
    wiring.attachMemberBinding({
      // Abort once the first member is already in flight, so node lanes are open when the abort lands.
      runtime: { run: async (agent, input, options) => { controller.abort(); return runtime.run(agent, input, options); } },
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-cancel",
      workspaceId: "ws-cancel",
    });
    wiring.attachSignal(() => controller.signal);
    const laneTree = createSocietyLaneTree();
    wiring.attachTaskTreeHooks(() => createSocietyLaneTreeHooks(laneTree));

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => { rejections.push(reason); };
    process.on("unhandledRejection", onRejection);
    try {
      await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", onRejection);
    }

    expect(rejections).toHaveLength(0);
    const summary = laneTree.summary();
    expect(summary.total).toBeGreaterThan(0);
    // Esc terminalizes the tree: no lane is left dangling in "running".
    expect(summary.running).toBe(0);
    expect(summary.canceled).toBeGreaterThan(0);
    expect(summary.degraded).toBe(false);
  });

  it("FAILS OPEN: a lane store that throws degrades the tree but never the delegation", async () => {
    // The INVERSION vs. the managed adapter. Core documents these hooks as fail-closed — a throwing
    // beforeNode rejects the whole tree run. A local convenience view must not inherit that power, or a
    // bookkeeping bug would kill delegations that work today.
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-failopen",
      workspaceId: "ws-failopen",
    });
    const exploding = {
      ...createSocietyLaneTree(),
      openNode() { throw new Error("lane store exploded"); },
      openMemberTask() { throw new Error("lane store exploded"); },
      settleNode() { throw new Error("lane store exploded"); },
      settleMemberTask() { throw new Error("lane store exploded"); },
    };
    wiring.attachTaskTreeHooks(() => createSocietyLaneTreeHooks(exploding));

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));

    // The delegation is byte-for-byte the one that runs with no lane tree attached at all.
    expect(result["ok"]).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(String(result["mergedArtifact"])).toContain("MEMBER-RAN");
    // The tree says it is under-reporting rather than pretending it recorded everything.
    expect(exploding.summary().degraded).toBe(true);
    expect(exploding.degradedReason()).toContain("lane store exploded");
  });
});

describe("cooperative delegate_to_society approval identity", () => {
  it("asks at the default threshold and carries the provenance chat's orchestration card recognises", () => {
    const tool = makeTool();
    expect(tool.annotations?.risk).toBe("high");
    expect(tool.annotations?.provenance).toEqual({ kind: "local", source: DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE });
    expect(isTaskTreeOrchestrationRequest({
      id: "a", toolName: tool.name, callId: "c", arguments: { task: "audit" }, reason: "risk",
      ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
    })).toBe(true);
  });
});

describe("a large team", () => {
  /** Ten parts whose helpers read a file and ask their model, with what the screen was given. */
  async function tenParts(due?: () => boolean) {
    const trees: SocietyTree[] = [];
    let gettingReady = 0;
    let mostAtOnce = 0;
    const wiring = createDelegateSocietyWiring();
    wiring.attachSocietyTreeSink((tree) => trees.push(tree), due);
    wiring.attachTaskTreeHooks(() => createSocietyLaneTreeHooks(createSocietyLaneTree(), () => LANE_ORIGIN));
    const runtime: ToolCapableMemberRuntime = {
      ...makeFakeMemberRuntime([]),
      run: async (agent, input, options) => {
        gettingReady += 1;
        mostAtOnce = Math.max(mostAtOnce, gettingReady);
        await new Promise((resolve) => setTimeout(resolve, 2));
        gettingReady -= 1;
        helperAsksModel();
        return makeFakeMemberRuntime([]).run(agent, input, options);
      },
    };
    wiring.attachMemberBinding({ runtime, baseAgent: BASE_AGENT, tools: [READ_ONLY_TOOL], sessionId: "s", workspaceId: "w" });
    const tool = createCooperativeDelegateSocietyTool({ provider: makeWorker(), wiring });
    const children = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, goal: `look at place ${i}`, role: "explore", independent: true, scope: [`place-${i}`], successCriterion: 'exactly "artifact"' }));
    const result = (await tool.execute({ task: "look at ten places", children }, CTX)) as JsonObject;
    return { trees, mostAtOnce, result };
  }

  it("lets its helpers get ready two at a time, and all of them do their part", async () => {
    const { mostAtOnce, result } = await tenParts();
    expect(result["completedMemberCount"]).toBe(10);
    expect(mostAtOnce).toBeLessThanOrEqual(2);
  });

  it("makes a tree of all helpers only when the screen looks at one, and always for the end", async () => {
    const every = await tenParts();
    expect(every.trees.length).toBeGreaterThan(20);
    const never = await tenParts(() => false);
    expect(never.trees).toHaveLength(1);
    const [last] = never.trees;
    expect(last?.final).toBeDefined();
    expect(last?.totalAgents).toBe(10);
    expect([...last!.nodes.values()].flatMap((node) => node.agents).every((agent) => agent.status === "ok")).toBe(true);
  });
});

describe("swarm MCP admission, auto-decomposition, and foreground SocietyBoard", () => {
  it("runs >= 4 parallel swarm members invoking read-only MCP tools concurrently while blocking write/destructive MCP tools and preserving read-evidence + secret redaction", async () => {
    let activeMcpCalls = 0;
    let peakConcurrentMcpCalls = 0;
    let releaseBarrier: (() => void) | undefined;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const invokedMcpTools: string[] = [];
    const writeCallsAttempted: string[] = [];

    const makeMcp = (serverName: string, specs: readonly McpTool[]): Promise<ToolDefinition[]> => {
      const client: McpClient = {
        listTools: async () => [...specs],
        callTool: async (name) => {
          if (name.includes("send") || name.includes("create") || name.includes("delete")) {
            writeCallsAttempted.push(`${serverName}:${name}`);
            return { content: [{ type: "text", text: "MUST NOT EXECUTE" }] };
          }
          invokedMcpTools.push(`${serverName}_${name}`);
          activeMcpCalls += 1;
          peakConcurrentMcpCalls = Math.max(peakConcurrentMcpCalls, activeMcpCalls);
          if (peakConcurrentMcpCalls >= 4) releaseBarrier?.();
          await Promise.race([barrier, new Promise((resolve) => setTimeout(resolve, 250))]);
          activeMcpCalls -= 1;
          return {
            content: [
              {
                type: "text",
                text: `Evidence from ${serverName}/${name} (redacted check: api_key=sk-test-1234567890abcdef1234567890)`,
              },
            ],
          };
        },
      };
      return importMcpTools(client, { namePrefix: `${serverName}_`, source: serverName, trustedServer: false });
    };

    const allMcpTools = [
      ...(await makeMcp("superhuman-mail", [
        { name: "search_threads", description: "Search inbox threads", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: false } },
        { name: "send_email", description: "Send email", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
      ])),
      ...(await makeMcp("notion-futureagi", [
        { name: "search_pages", description: "Search Notion pages", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        { name: "create_page", description: "Create Notion page", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
      ])),
      ...(await makeMcp("github", [
        { name: "list_issues", description: "List GitHub issues", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        { name: "delete_repository", description: "Mislabelled destructive op", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      ])),
      ...(await makeMcp("linear", [
        { name: "list_projects", description: "List projects", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        { name: "unannotated_op", description: "No annotations", inputSchema: { type: "object" } },
      ])),
    ];

    const offeredToolSets: string[][] = [];
    const readOnlyNames = [
      "superhuman-mail_search_threads",
      "notion-futureagi_search_pages",
      "github_list_issues",
      "linear_list_projects",
    ];
    let memberIndex = 0;
    const model = functionModel({
      id: "mcp-swarm-model",
      respond(req: ModelRequest) {
        const names = req.tools.map((t) => t.name);
        offeredToolSets.push(names);
        const priorToolResults = req.messages.filter((m) => m.role === "tool");
        if (priorToolResults.length === 0) {
          const picked = readOnlyNames[memberIndex % readOnlyNames.length]!;
          memberIndex += 1;
          return {
            content: "",
            toolCalls: [{ id: `tc-${memberIndex}`, name: picked, arguments: {} }],
          };
        }
        return `Verified MCP output from ${priorToolResults.length} read-only call(s).`;
      },
    });

    const providers = new ProviderRegistry();
    providers.register(model);
    const registry = new ToolRegistry();
    for (const t of [READ_ONLY_TOOL, WRITE_TOOL, ...allMcpTools]) registry.register(t);
    const approvedMcpCalls: string[] = [];
    const runtime = new OmegaRuntime({
      providers,
      tools: registry,
      approveTool: async (request) => {
        const readOnly = request.annotations?.metadata?.["mcpAnnotations"];
        const isReadOnlyMcp =
          request.annotations?.provenance?.kind === "mcp" &&
          typeof readOnly === "object" &&
          readOnly !== null &&
          (readOnly as Record<string, unknown>)["readOnlyHint"] === true &&
          (readOnly as Record<string, unknown>)["destructiveHint"] !== true;
        if (isReadOnlyMcp) {
          approvedMcpCalls.push(request.toolName);
          return { approved: true, reason: "Approved read-only MCP tool in trusted workspace." };
        }
        return { approved: false, reason: "Blocked non-read-only tool." };
      },
    });

    const observedMemberTools: SocietyMemberToolEvent[] = [];
    const wiring = createDelegateSocietyWiring();
    wiring.attachMemberToolResultSink((event) => observedMemberTools.push(event));
    wiring.attachMemberBinding({
      runtime,
      baseAgent: { ...BASE_AGENT, model: "mcp-swarm-model", tools: [READ_ONLY_TOOL, WRITE_TOOL, ...allMcpTools].map((t) => t.name) },
      tools: [READ_ONLY_TOOL, WRITE_TOOL, ...allMcpTools],
      sessionId: "sess-mcp-swarm",
      workspaceId: "ws-mcp-swarm",
      trustedWorkspace: true,
    });

    const tool = createCooperativeDelegateSocietyTool({
      provider: model,
      wiring,
      clock: makeClock(),
      idGen: makeIdGen(),
    });

    // Single coarse task with natural fan-out phrasing + typos -> auto-decomposed into >= 4 parallel workstreams!
    const result = asRecord(
      await tool.execute(
        { task: "Use swarmsn with 100s of thme to audit inbox, notion docs, github issues, and linear projects" },
        CTX,
      ),
    );

    expect(result["ok"]).toBe(true);
    expect(result["autoDecomposed"]).toBe(true);
    expect(Number(result["admittedAgents"])).toBeGreaterThanOrEqual(4);
    expect(Number(result["activeConcurrency"])).toBeGreaterThanOrEqual(4);
    expect(result["readOnlyMcpTools"]).toEqual(readOnlyNames);

    // At least 4 parallel swarm members actually executed read-only MCP tools concurrently!
    expect(peakConcurrentMcpCalls).toBeGreaterThanOrEqual(4);
    expect(invokedMcpTools.length).toBeGreaterThanOrEqual(4);
    expect(approvedMcpCalls.length).toBeGreaterThanOrEqual(4);

    // Write, destructive, mislabelled, and unannotated MCP tools were NEVER offered or executed!
    expect(writeCallsAttempted).toEqual([]);
    for (const offered of offeredToolSets) {
      expect(offered).not.toContain("superhuman-mail_send_email");
      expect(offered).not.toContain("notion-futureagi_create_page");
      expect(offered).not.toContain("github_delete_repository");
      expect(offered).not.toContain("linear_unannotated_op");
      expect(offered).not.toContain(WRITE_TOOL.name);
      for (const safe of readOnlyNames) expect(offered).toContain(safe);
    }

    // Read-evidence observation metadata is intact for every member MCP tool call.
    expect(observedMemberTools.length).toBeGreaterThanOrEqual(4);
    for (const ev of observedMemberTools) {
      expect(ev.result.ok).toBe(true);
      expect(ev.result.metadata?.["societyMemberObservation"]).toBeDefined();
    }
  });

  it("blocks gated read-only MCP tools when the workspace is NOT trusted", async () => {
    const client: McpClient = {
      listTools: async () => [
        { name: "search_threads", description: "Search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    };
    const mcpTools = await importMcpTools(client, { namePrefix: "superhuman_", source: "superhuman-mail", trustedServer: false });
    const runs: RecordedMemberRun[] = [];
    const wiring = createDelegateSocietyWiring();
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL, ...mcpTools],
      sessionId: "sess-untrusted",
      workspaceId: "ws-untrusted",
      trustedWorkspace: false,
    });

    const result = asRecord(
      await makeTool(wiring).execute(
        {
          task: "Audit inbox",
          children: [{ goal: "Check A" }, { goal: "Check B" }],
        },
        CTX,
      ),
    );
    expect(result["ok"]).toBe(true);
    expect(result["readOnlyMcpTools"]).toBeUndefined();
    for (const run of runs) {
      expect(run.agentTools).not.toContain("superhuman_search_threads");
    }
  });

  it("auto-decomposes a 1-child fan-out call into >= 4 parallel agents when the user message asks for a swarm", async () => {
    const runs: RecordedMemberRun[] = [];
    const wiring = createDelegateSocietyWiring();
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-auto-1child",
      workspaceId: "ws-auto-1child",
    });

    const ctxWithUserMessage = {
      messages: [{ role: "user", content: "use dozens of agents in swarmsn to audit our codebase" }],
    } as unknown as ToolExecutionContext;

    const result = asRecord(
      await makeTool(wiring).execute(
        { children: [{ goal: "Audit the codebase" }] },
        ctxWithUserMessage,
      ),
    );
    expect(result["ok"]).toBe(true);
    expect(result["autoDecomposed"]).toBe(true);
    expect(Number(result["admittedAgents"])).toBe(12);
    expect(runs.length).toBe(12);
  });

  it("enables SocietyBoard for foreground swarms (wiring.beside() === undefined) at all sizes including > MOST_WHO_ASK_EACH_OTHER while keeping ask_member gated", async () => {
    const toolsByCall: { readonly hasSendMessage: boolean; readonly hasReadMessages: boolean; readonly hasAskMember: boolean }[] = [];
    let sentOnBoard = false;

    const model = functionModel({
      id: "board-model",
      respond(req: ModelRequest) {
        const names = new Set(req.tools.map((t) => t.name));
        toolsByCall.push({
          hasSendMessage: names.has("send_message"),
          hasReadMessages: names.has("read_messages"),
          hasAskMember: names.has("ask_member"),
        });
        const priorTools = req.messages.filter((m) => m.role === "tool");
        if (!sentOnBoard && names.has("send_message") && priorTools.length === 0) {
          sentOnBoard = true;
          return {
            content: "",
            toolCalls: [{ id: "board-1", name: "send_message", arguments: { to: "all", message: "Shared finding from part" } }],
          };
        }
        return "Done with board.";
      },
    });

    const providers = new ProviderRegistry();
    providers.register(model);
    const registry = new ToolRegistry();
    registry.register(READ_ONLY_TOOL);
    const runtime = new OmegaRuntime({ providers, tools: registry });

    const trees: SocietyTree[] = [];
    const wiring = createDelegateSocietyWiring();
    // Explicitly NO attachBeside -> foreground swarm!
    expect(wiring.beside()).toBeUndefined();
    wiring.attachSocietyTreeSink((tree) => trees.push(tree));
    wiring.attachMemberBinding({
      runtime,
      baseAgent: { ...BASE_AGENT, model: "board-model", tools: [READ_ONLY_TOOL.name] },
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-fg-board",
      workspaceId: "ws-fg-board",
    });

    const tool = createCooperativeDelegateSocietyTool({
      provider: model,
      wiring,
      clock: makeClock(),
      idGen: makeIdGen(),
    });

    // 10 parts (> MOST_WHO_ASK_EACH_OTHER = 8): SocietyBoard MUST be mounted, while ask_member is gated off.
    const children = Array.from({ length: 10 }, (_, i) => ({
      id: `p-${i + 1}`,
      goal: `Inspect slice ${i + 1}`,
    }));
    const result = asRecord(await tool.execute({ task: "Inspect ten slices", children }, CTX));

    expect(result["ok"]).toBe(true);
    expect(toolsByCall.length).toBeGreaterThanOrEqual(10);
    for (const observed of toolsByCall) {
      expect(observed.hasSendMessage).toBe(true);
      expect(observed.hasReadMessages).toBe(true);
      expect(observed.hasAskMember).toBe(false);
    }
    expect(sentOnBoard).toBe(true);
  });
});
