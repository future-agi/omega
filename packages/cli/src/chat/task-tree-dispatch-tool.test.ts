import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "@omega/core";
import type { BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import {
  OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  createTaskTreeDispatchTool,
} from "./task-tree-dispatch-tool.js";

function fakeModel(responseText: string, calls: ModelRequest[] = []): ModelProvider {
  return {
    id: "fake-dispatch-planner",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      calls.push(request);
      return { content: responseText };
    },
  };
}

function toolDef(name: string): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
    async execute() {
      return { ok: true };
    },
  };
}

const TREE_RESPONSE = JSON.stringify({
  mode: "tree",
  rationale: "The work can start with independent research and implementation lanes, then integrate.",
  nodes: [
    {
      id: "inspect",
      title: "Inspect seams",
      objective: "Inspect existing memory, society, and tool seams.",
      role: "researcher",
      dependsOn: [],
      successCriteria: ["Reusable seams are identified."],
      expectedEvidence: ["file references"],
    },
    {
      id: "implement",
      title: "Implement bridge",
      objective: "Implement the reusable bridge.",
      role: "coder",
      dependsOn: [],
      successCriteria: ["Bridge is wired through runtime."],
      expectedEvidence: ["tests and diff"],
    },
    {
      id: "integrate",
      title: "Integrate results",
      objective: "Review lane outputs and integrate them into the main answer.",
      role: "integrator",
      dependsOn: ["inspect", "implement"],
      successCriteria: ["No completion claim without receipts."],
      expectedEvidence: ["background task receipts"],
    },
  ],
});

const PARTIAL_ORGAN_TREE_RESPONSE = JSON.stringify({
  mode: "tree",
  rationale: "Gather external context, then synthesize.",
  nodes: [
    {
      id: "external-research",
      title: "Gather external research",
      objective: "Gather current external context for the organism run.",
      role: "researcher",
      lane: "researcher",
      dependsOn: [],
      successCriteria: ["External context is captured."],
      expectedEvidence: ["web_search notes"],
    },
    {
      id: "synthesize",
      title: "Synthesize evidence",
      objective: "Synthesize the gathered context into a receipt-visible result.",
      role: "integrator",
      lane: "society",
      dependsOn: ["external-research"],
      successCriteria: ["Synthesis is captured."],
      expectedEvidence: ["synthesis artifact"],
    },
  ],
});

const REMOTE_REPO_BOOTSTRAP_TREE_RESPONSE = JSON.stringify({
  mode: "tree",
  rationale: "Acquire the repo, implement, then verify.",
  nodes: [
    {
      id: "inspect",
      title: "Acquire and inspect repo",
      objective: "Clone Lightning-AI/lightning if absent and inspect the CometLogger implementation.",
      role: "researcher",
      lane: "researcher",
      dependsOn: [],
      successCriteria: ["Repository source is available locally."],
      expectedEvidence: ["Repo path and files inspected."],
    },
    {
      id: "implement",
      title: "Implement logger metadata",
      objective: "Edit CometLogger name/version behavior and add tests.",
      role: "coder",
      lane: "coder",
      dependsOn: ["inspect"],
      successCriteria: ["Tests cover name and version."],
      expectedEvidence: ["Diff and test output."],
    },
  ],
});

const INCOMPLETE_PREFLIGHT_SNAPSHOT = [
  "Available Omega capability stack for this organism turn:",
  "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
  "Latest organism_status preflight audit for this organism turn:",
  "- full capability visible: no.",
  "- task-tree core ready: yes.",
  "- status organs ready: no; missing: realtime_status.",
  "- three-lane tools ready: unknown.",
  "- organism_status next actions: Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
  "- Treat missing or false audit fields as planning constraints, not as ready capabilities.",
].join("\n");

describe("task-tree dispatch tool", () => {
  it("defers remote repo clone/acquisition nodes instead of launching read-only background lanes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeDispatchTool({
      provider: fakeModel(REMOTE_REPO_BOOTSTRAP_TREE_RESPONSE),
      getTools: () => [
        toolDef("run_task_tree"),
        toolDef("drive_task_tree"),
        toolDef("inspect_task_tree"),
        toolDef("start_background_task"),
        toolDef("inspect_background_tasks"),
      ],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
    });

    const out = await tool.execute({
      task:
        "Fix this real issue in the open-source repo Lightning-AI/lightning (clone it if needed): " +
        "CometLogger does not implement name() and version() class methods. Add an implementation and tests, then verify.",
    }, {} as never) as { readonly deferred?: readonly { readonly id?: string; readonly reason?: string }[]; readonly nextActions?: readonly string[] };

    expect(starts).toHaveLength(0);
    expect(out.deferred).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "inspect",
        reason: "remote_repo_clone_requires_foreground_bootstrap",
      }),
    ]));
    expect(out.nextActions?.join("\n")).toContain("first clone the named repo");
  });

  it("plans a generic tree and starts only first-wave background lanes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const calls: ModelRequest[] = [];
    const tool = createTaskTreeDispatchTool({
      provider: fakeModel(TREE_RESPONSE, calls),
      getTools: () => [
        toolDef("run_task_tree"),
        toolDef("drive_task_tree"),
        toolDef("inspect_task_tree"),
        toolDef("advance_task_tree"),
        toolDef("start_background_task"),
        toolDef("inspect_background_tasks"),
        toolDef("request_background_merge"),
        toolDef("run_task_tree_direct"),
        toolDef("run_task_tree_elastic"),
        toolDef("run_task_tree_society"),
        toolDef("delegate_to_society"),
        toolDef("workflow_status"),
      ],
      start: (spec) => {
        starts.push(spec);
        const id = `bg-${starts.length}`;
        return {
          ok: true,
          id,
          agent: spec.agentId,
          task: spec.task,
          status: "running",
          scope: spec.agentId === "coder" ? "all" : "read-only",
          inspectCommand: `/task ${id}`,
          mergeCommand: `/merge-task ${id}`,
          cancelCommand: `/cancel-task ${id}`,
        };
      },
    });

    expect(tool.annotations).toMatchObject({
      readOnly: false,
      risk: "high",
      approval: { mode: "on-risk" },
    });

    const out = await tool.execute({
      task: "Wire the organism organs into chat.",
      environmentSnapshot: "Available Omega capability stack: task-tree orchestration, memory, society/direct synthesis.",
      complexitySignals: ["multi-component", "parallelizable"],
    }, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
      mode: "tree",
      executes: true,
      verified: false,
      startedCount: 2,
      deferredCount: 1,
      planningContext: {
        environmentSnapshot: "Available Omega capability stack: task-tree orchestration, memory, society/direct synthesis.",
        complexitySignals: ["multi-component", "parallelizable"],
      },
      executionCapabilities: {
        taskTreeCoreReady: true,
        threeLaneToolsReady: true,
        advanceToolReady: true,
        routes: {
          background: {
            available: true,
            tools: ["start_background_task", "inspect_background_tasks", "request_background_merge"],
          },
          direct: {
            available: true,
            tools: ["run_task_tree_direct", "run_task_tree", "drive_task_tree", "advance_task_tree", "inspect_task_tree"],
          },
          elastic: {
            available: true,
            tools: ["run_task_tree_elastic"],
          },
          society: {
            available: true,
            tools: ["run_task_tree_society", "delegate_to_society"],
          },
        },
      },
    });
    expect(starts.map((start) => start.agentId)).toEqual(["researcher", "coder"]);
    expect(starts[0]?.origin).toMatchObject({
      protocol: "omega-chat-background-task-origin/v0",
      source: "dispatch_task_tree",
      rootTask: "Wire the organism organs into chat.",
      node: { id: "inspect", lane: "researcher" },
    });
    expect(starts[1]?.origin).toMatchObject({
      node: { id: "implement", lane: "coder" },
    });
    expect(starts[0]?.task).toContain("Root task: Wire the organism organs into chat.");
    expect(starts[1]?.task).toContain("Success criteria:");
    expect((out.started as Array<Record<string, unknown>>).map((entry) => entry.taskId)).toEqual(["bg-1", "bg-2"]);
    expect(out.deferred).toEqual([
      expect.objectContaining({
        id: "integrate",
        reason: "waiting_on_dependencies",
      }),
    ]);
    expect(JSON.stringify(out)).toContain("/merge-task bg-2");
    expect(JSON.stringify(out.nextActions)).toContain("inspect_task_tree");
    expect(JSON.stringify(out.nextActions)).toContain("drive_task_tree");
    expect(String(calls[0]?.messages[0]?.content)).toContain("Planner workflow rubric");
  });

  it("reports partial organ coverage before a parked background-first tree is driven", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeDispatchTool({
      provider: fakeModel(PARTIAL_ORGAN_TREE_RESPONSE),
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-external-research", agent: spec.agentId, task: spec.task, status: "running" };
      },
    });

    const out = await tool.execute({ task: "Wire the full organism stack." }, {} as never) as Record<string, unknown>;

    expect(starts).toHaveLength(1);
    expect(out).toMatchObject({
      ok: true,
      mode: "tree",
      executes: true,
      startedCount: 1,
      deferredCount: 1,
      laneMix: {
        nodeCount: 2,
        backgroundLaneCount: 1,
        societyLaneCount: 1,
        directLaneCount: 0,
        fullOrganismLaneMix: false,
      },
      organCoverage: {
        coveredNodeCount: 1,
        externalResearchNodeCount: 1,
        runtimeOrganNodeCount: 0,
        fullStackOrganCoverage: false,
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("Lane mix is partial");
    expect(JSON.stringify(out.nextActions)).toContain("direct lane evidence");
    expect(JSON.stringify(out.nextActions)).toContain("Organ coverage is partial");
    expect(JSON.stringify(out.nextActions)).toContain("do not claim full-stack Omega organism coverage");
    expect(JSON.stringify(out.nextActions)).toContain("runtime organs");
  });

  it("surfaces incomplete organism_status preflight audits in immediate dispatch receipts", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeDispatchTool({
      provider: fakeModel(TREE_RESPONSE),
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
    });

    const out = await tool.execute({
      task: "Wire the full organism stack.",
      environmentSnapshot: INCOMPLETE_PREFLIGHT_SNAPSHOT,
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      mode: "tree",
      preflightAudit: {
        clean: false,
        fullCapabilityVisible: "no",
        taskTreeCoreReady: "yes",
        statusOrgansReady: "no",
        threeLaneToolsReady: "unknown",
        missingStatusOrgans: ["realtime_status"],
        nextActions: [
          "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
        ],
      },
      planningContext: {
        environmentSnapshot: INCOMPLETE_PREFLIGHT_SNAPSHOT,
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("organism_status preflight audit is incomplete");
    expect(JSON.stringify(out.nextActions)).toContain("Next action: Do not claim full Omega organism integration until these status organs are visible: realtime_status.");
    expect(JSON.stringify(out.nextActions)).toContain("Do not claim full Omega organism readiness");
  });

  it("respects launch limits and allowed background agents", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeDispatchTool({
      provider: fakeModel(TREE_RESPONSE),
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${starts.length}`, agent: spec.agentId, task: spec.task };
      },
    });

    const out = await tool.execute({
      task: "Fan out only research.",
      maxLaunches: 1,
      allowedAgents: ["researcher"],
    }, {} as never) as Record<string, unknown>;

    expect(starts.map((start) => start.agentId)).toEqual(["researcher"]);
    expect(out).toMatchObject({
      startedCount: 1,
      deferredCount: 2,
    });
    expect(out.deferred).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "implement", reason: "agent_not_allowed" }),
      expect.objectContaining({ id: "integrate", reason: "waiting_on_dependencies" }),
    ]));
  });

  it("does not start background work when the planner selects the single path", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeDispatchTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One direct answer is enough." })),
      getTools: () => [
        toolDef("run_task_tree"),
        toolDef("drive_task_tree"),
        toolDef("inspect_task_tree"),
        toolDef("advance_task_tree"),
        toolDef("run_task_tree_direct"),
      ],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-1", agent: spec.agentId, task: spec.task };
      },
    });

    await expect(tool.execute({ task: "Say hello." }, {} as never)).resolves.toMatchObject({
      ok: true,
      mode: "single",
      executes: false,
      verified: false,
      started: [],
      executionCapabilities: {
        taskTreeCoreReady: true,
        advanceToolReady: true,
        routes: {
          direct: { available: true },
        },
      },
    });
    expect(starts).toEqual([]);
  });

  it("rejects an empty task", async () => {
    const tool = createTaskTreeDispatchTool({
      provider: fakeModel(JSON.stringify({ mode: "single" })),
      start: () => ({ ok: true, id: "bg-1" }),
    });

    await expect(tool.execute({ task: "   " }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("non-empty"),
    });
  });
});

describe("task-tree dispatch — the caller's stop (an interrupted turn or /task-tree run)", () => {
  it("an aborted planner call THROWS instead of falling back, so nothing is launched after the stop", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const controller = new AbortController();
    const calls: ModelRequest[] = [];
    const tool = createTaskTreeDispatchTool({
      provider: {
        id: "hanging-planner",
        supports: ["text"],
        async generate(request: ModelRequest): Promise<ModelResponse> {
          calls.push(request);
          controller.abort(); // Esc while the planner is thinking; this provider ignores the signal
          return new Promise<ModelResponse>(() => {});
        },
      },
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
    });
    await expect(tool.execute({ task: "Build and test a parser" }, { signal: controller.signal } as never)).rejects.toThrow(/cancelled/);
    expect(calls[0]!.signal).toBe(controller.signal);
    expect(starts).toHaveLength(0);
  });

  it("a stop that lands between lane launches starts no further lane and defers the rest as interrupted", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const controller = new AbortController();
    const tool = createTaskTreeDispatchTool({
      provider: fakeModel(TREE_RESPONSE),
      start: (spec) => {
        starts.push(spec);
        controller.abort(); // the user stopped right after the first lane started
        return { ok: true, id: `bg-${starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
    });
    const out = await tool.execute({ task: "Build a reusable bridge" }, { signal: controller.signal } as never) as {
      readonly deferred?: readonly { readonly id?: string; readonly reason?: string }[];
    };
    expect(starts).toHaveLength(1);
    expect(out.deferred).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "implement", reason: "interrupted" }),
    ]));
  });
});
