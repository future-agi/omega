import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";
import { decideOrganismWorkflowChoice } from "./organism-workflow-choice.js";
import { taskTreeBackgroundContinuationPrompt } from "./task-tree-continuation-hint.js";
import { chatWorkflowTaskTreeContinuationControlMessage } from "./workflow-task-tree-continuation-control.js";
import {
  chatWorkflowTurnRouteControlMessage,
  resolveChatWorkflowTurnRoute,
} from "./workflow-turn-route.js";
import {
  createWorkflowOrganismEntryProvider,
  ORGANISM_ENTRY_MAX_STEPS,
  ORGANISM_ENTRY_STATUS_TOOL_CALL_ID,
  ORGANISM_ENTRY_WAIT_MS,
  ORGANISM_ENTRY_TOOL_CALL_ID,
} from "./workflow-organism-entry-provider.js";

class CapturingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  seen = 0;
  requests: ModelRequest[] = [];
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.seen += 1;
    this.requests.push(request);
    return { content: "delegate reply" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen += 1;
    this.requests.push(request);
    yield { kind: "model.stream.delta", content: "delegate reply" };
    yield { kind: "model.stream.completed", response: { content: "delegate reply" } };
  }
}

class DuplicateRunTaskTreeProvider implements ModelProvider {
  readonly id = "duplicate-run-tree";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    return {
      content: "",
      toolCalls: [duplicateRunTaskTreeCall()],
    };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    const toolCall = duplicateRunTaskTreeCall();
    yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response: { content: "", toolCalls: [toolCall] } };
  }
}

class DuplicateDriveTaskTreeProvider implements ModelProvider {
  readonly id = "duplicate-drive-tree";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    return {
      content: "",
      toolCalls: [duplicateDriveTaskTreeCall()],
    };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    const toolCall = duplicateDriveTaskTreeCall();
    yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response: { content: "", toolCalls: [toolCall] } };
  }
}

function duplicateRunTaskTreeCall(): ToolCall {
  return { id: "duplicate-run-tree", name: "run_task_tree", arguments: { task: "repeat tree" } };
}

function duplicateDriveTaskTreeCall(): ToolCall {
  return { id: "duplicate-drive-tree", name: "drive_task_tree", arguments: { latest: true } };
}

function requestWithControl(input: {
  readonly alreadyCalled?: boolean;
  readonly alreadyStatusCalled?: boolean;
  readonly includeTool?: boolean;
  readonly taskTreeRoute?: "auto" | "society" | "elastic";
  readonly tools?: ModelRequest["tools"];
  readonly statusNextActions?: readonly string[];
} = {}): ModelRequest {
  const choice = decideOrganismWorkflowChoice({
    text: "Inspect memory and MCP seams, wire modules, and add tests.",
    // The provider under test consumes a classifier route control, which signals only produce
    // when signal auto-routing is opted in (OMEGA_CHAT_ORGANISM_AUTO=1).
    autoRoute: true,
  });
  const route = resolveChatWorkflowTurnRoute({
    override: "auto",
    choice,
    societyModeOn: false,
    societyAutoMode: true,
    societyElasticMode: false,
  });
  const control = chatWorkflowTurnRouteControlMessage(route, choice, {
    ...(input.taskTreeRoute !== undefined ? { taskTreeRoute: input.taskTreeRoute } : {}),
  })!;
  return {
    agent: {
      id: "agent",
      name: "Agent",
      instructions: "test",
      model: "fixture",
      tools: ["run_task_tree"],
    },
    messages: [
      { role: "system", content: "system" },
      control,
      { role: "user", content: "Inspect memory and MCP seams, wire modules, and add tests." },
      ...(input.alreadyStatusCalled === true
        ? [
            { role: "assistant" as const, content: "", toolCalls: [{ id: ORGANISM_ENTRY_STATUS_TOOL_CALL_ID, name: "organism_status" as const, arguments: {} }] },
            {
              role: "tool" as const,
              name: "organism_status",
              toolCallId: ORGANISM_ENTRY_STATUS_TOOL_CALL_ID,
              content: JSON.stringify({
                ok: true,
                organism: {
                  fullCapabilityVisible: true,
                  taskTreeCoreReady: true,
                  statusOrgansReady: true,
                  threeLaneToolsReady: true,
                  missingStatusOrgans: [],
                  missingCoreTools: [],
                },
                nextActions: input.statusNextActions ?? [
                  "Use organism_status for integration posture, then ground completion claims in workflow_status and task-tree receipts.",
                ],
              }),
            },
          ]
        : []),
      ...(input.alreadyCalled === true
        ? [
            { role: "assistant" as const, content: "", toolCalls: [{ id: ORGANISM_ENTRY_TOOL_CALL_ID, name: "run_task_tree" as const, arguments: {} }] },
            { role: "tool" as const, name: "run_task_tree", toolCallId: ORGANISM_ENTRY_TOOL_CALL_ID, content: "{}" },
          ]
        : []),
    ],
    tools: input.includeTool === false ? [] : input.tools !== undefined
      ? [...input.tools]
      : [{ name: "run_task_tree", description: "run tree", inputSchema: { type: "object" } }],
    modalities: ["text"],
  };
}

function requestWithContinuationControl(input: {
  readonly alreadyCalled?: boolean;
  readonly includeTool?: boolean;
  readonly previousTurnAlreadyCalled?: boolean;
} = {}): ModelRequest {
  const control = chatWorkflowTaskTreeContinuationControlMessage({
    route: "elastic",
    waitMs: 1250,
    maxSteps: 4,
  });
  const prompt = taskTreeBackgroundContinuationPrompt({
    route: "elastic",
    waitMs: 1250,
    maxSteps: 4,
  });
  return {
    agent: {
      id: "agent",
      name: "Agent",
      instructions: "test",
      model: "fixture",
      tools: ["drive_task_tree"],
    },
    messages: [
      { role: "system", content: "system" },
      ...(input.previousTurnAlreadyCalled === true
        ? [
            { role: "user" as const, content: "previous continuation" },
            { role: "assistant" as const, content: "", toolCalls: [{ id: "previous-drive", name: "drive_task_tree" as const, arguments: {} }] },
            { role: "tool" as const, name: "drive_task_tree", toolCallId: "previous-drive", content: "{}" },
          ]
        : []),
      control,
      { role: "user", content: prompt },
      ...(input.alreadyCalled === true
        ? [
            { role: "assistant" as const, content: "", toolCalls: [{ id: "omega-workflow-drive-task-tree", name: "drive_task_tree" as const, arguments: {} }] },
            { role: "tool" as const, name: "drive_task_tree", toolCallId: "omega-workflow-drive-task-tree", content: "{}" },
          ]
        : []),
    ],
    tools: input.includeTool === false ? [] : [{ name: "drive_task_tree", description: "drive tree", inputSchema: { type: "object" } }],
    modalities: ["text"],
  };
}

describe("workflow organism entry provider", () => {
  it("does not put internal omega metadata on synthetic tool calls", async () => {
    const inner = new CapturingProvider();
    const provider = createWorkflowOrganismEntryProvider(inner);
    const tools = [{ name: "run_task_tree", description: "run tree", inputSchema: { type: "object" } }];
    const response = await provider.generate(requestWithControl({ tools }));
    expect(response.toolCalls?.[0]).not.toHaveProperty("providerMetadata");
    expect(response.toolCalls?.[0]).not.toHaveProperty("extra_content");
  });
  it("preserves tool-result media support from the wrapped transport", () => {
    const inner: ModelProvider = {
      id: "media-capable",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      generate: async () => ({ content: "ok" })
    };

    expect(createWorkflowOrganismEntryProvider(inner).toolResultMedia).toBe(inner.toolResultMedia);
  });

  it("synthesizes organism_status before run_task_tree when the control-plane tool is visible", async () => {
    const inner = new CapturingProvider();
    const provider = createWorkflowOrganismEntryProvider(inner);
    const tools = [
      { name: "organism_status", description: "organism posture", inputSchema: { type: "object" } },
      { name: "run_task_tree", description: "run tree", inputSchema: { type: "object" } },
    ];

    const first = await provider.generate(requestWithControl({ tools }));
    expect(inner.seen).toBe(0);
    expect(first.toolCalls).toEqual([expect.objectContaining({
      id: ORGANISM_ENTRY_STATUS_TOOL_CALL_ID,
      name: "organism_status",
      arguments: {},
    })]);

    const second = await provider.generate(requestWithControl({ tools, alreadyStatusCalled: true }));
    expect(second.toolCalls).toEqual([expect.objectContaining({
      id: ORGANISM_ENTRY_TOOL_CALL_ID,
      name: "run_task_tree",
      arguments: expect.objectContaining({
        planningIntent: "organism_entry",
        environmentSnapshot: expect.stringContaining("Latest organism_status preflight audit"),
      }),
    })]);
  });

  it("synthesizes exactly one run_task_tree call from route control", async () => {
    const inner = new CapturingProvider();
    const provider = createWorkflowOrganismEntryProvider(inner);
    const response = await provider.generate(requestWithControl());

    expect(inner.seen).toBe(0);
    expect(response.content).toBe("");
    expect(response.toolCalls).toEqual([expect.objectContaining({
      id: ORGANISM_ENTRY_TOOL_CALL_ID,
      name: "run_task_tree",
      arguments: expect.objectContaining({
        task: "Inspect memory and MCP seams, wire modules, and add tests.",
        route: "auto",
        waitMs: ORGANISM_ENTRY_WAIT_MS,
        maxSteps: ORGANISM_ENTRY_MAX_STEPS,
        planningIntent: "organism_entry",
        environmentSnapshot: expect.stringContaining("task-tree orchestration"),
        workstreamContract: expect.objectContaining({
          protocol: "omega-chat-organism-workstream-contract/v0",
          parallelRoadmapRun: expect.objectContaining({
            roadmapNodeId: "roadmap-workstream",
            runStatusNodeId: "benchmark-workstream",
          }),
        }),
        complexitySignals: expect.arrayContaining([
          "multi-file or cross-component implementation",
          "tests, verification, or review",
        ]),
      }),
    })]);
  });

  it("passes the available Omega capability stack as the planning environment snapshot", async () => {
    const inner = new CapturingProvider();
    const provider = createWorkflowOrganismEntryProvider(inner);
    const response = await provider.generate(requestWithControl({
      alreadyStatusCalled: true,
      tools: [
        { name: "organism_status", description: "organism posture", inputSchema: { type: "object" } },
        { name: "run_task_tree", description: "run tree", inputSchema: { type: "object" } },
        { name: "workflow_status", description: "workflow posture", inputSchema: { type: "object" } },
        { name: "drive_task_tree", description: "drive tree", inputSchema: { type: "object" } },
        { name: "run_task_tree_elastic", description: "elastic tree", inputSchema: { type: "object" } },
        { name: "society_status", description: "society posture", inputSchema: { type: "object" } },
        { name: "start_background_task", description: "background", inputSchema: { type: "object" } },
        { name: "request_background_merge", description: "merge", inputSchema: { type: "object" } },
        { name: "remember", description: "memory write", inputSchema: { type: "object" } },
        { name: "recall", description: "memory read", inputSchema: { type: "object" } },
        { name: "memory_status", description: "memory posture", inputSchema: { type: "object" } },
        { name: "file_search", description: "workspace search", inputSchema: { type: "object" } },
        { name: "tool_search", description: "tool discovery", inputSchema: { type: "object" } },
        { name: "tooling_status", description: "tooling posture", inputSchema: { type: "object" } },
        { name: "framework_status", description: "framework posture", inputSchema: { type: "object" } },
        { name: "schedule_task", description: "event continuation", inputSchema: { type: "object" } },
        { name: "safety_status", description: "safety posture", inputSchema: { type: "object" } },
        { name: "component_status", description: "component posture", inputSchema: { type: "object" } },
      ],
    }));

    const snapshot = response.toolCalls?.[0]?.arguments.environmentSnapshot;
    expect(snapshot).toEqual(expect.stringContaining("Available Omega capability stack"));
    expect(snapshot).toEqual(expect.stringContaining("organism control plane"));
    expect(snapshot).toEqual(expect.stringContaining("organism_status"));
    expect(snapshot).toEqual(expect.stringContaining("task-tree orchestration"));
    expect(snapshot).toEqual(expect.stringContaining("workflow_status"));
    expect(snapshot).toEqual(expect.stringContaining("background lanes"));
    expect(snapshot).toEqual(expect.stringContaining("society/direct synthesis"));
    expect(snapshot).toEqual(expect.stringContaining("society_status"));
    expect(snapshot).toEqual(expect.stringContaining("memory"));
    expect(snapshot).toEqual(expect.stringContaining("workspace evidence"));
    expect(snapshot).toEqual(expect.stringContaining("tool discovery and MCP/platform"));
    expect(snapshot).toEqual(expect.stringContaining("framework/tool-forge organs"));
    expect(snapshot).toEqual(expect.stringContaining("component/release audit"));
    expect(snapshot).toEqual(expect.stringContaining("scheduling and safety"));
    expect(snapshot).toEqual(expect.stringContaining("safety_status"));
    expect(snapshot).toEqual(expect.stringContaining("component_status"));
    expect(snapshot).toEqual(expect.stringContaining("memory_status"));
    expect(snapshot).toEqual(expect.stringContaining("tooling_status"));
    expect(snapshot).toEqual(expect.stringContaining("framework_status"));
    expect(snapshot).toEqual(expect.stringContaining("total tools visible to planner: 18"));
    expect(snapshot).toEqual(expect.stringContaining("Latest organism_status preflight audit"));
    expect(snapshot).toEqual(expect.stringContaining("full capability visible: yes"));
    expect(snapshot).toEqual(expect.stringContaining("status organs ready: yes"));
    expect(snapshot).toEqual(expect.stringContaining("organism_status next actions"));
    expect(snapshot).toEqual(expect.stringContaining("ground completion claims in workflow_status"));
  });

  it("threads organism_status nextActions into the synthetic task-tree planning snapshot", async () => {
    const provider = createWorkflowOrganismEntryProvider(new CapturingProvider());
    const response = await provider.generate(requestWithControl({
      alreadyStatusCalled: true,
      statusNextActions: [
        "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
        "Task-tree core tools are incomplete; do not claim autonomous dependency distribution is ready.",
      ],
      tools: [
        { name: "organism_status", description: "organism posture", inputSchema: { type: "object" } },
        { name: "run_task_tree", description: "run tree", inputSchema: { type: "object" } },
      ],
    }));

    const snapshot = response.toolCalls?.[0]?.arguments.environmentSnapshot;
    expect(snapshot).toEqual(expect.stringContaining("organism_status next actions"));
    expect(snapshot).toEqual(expect.stringContaining("Do not claim full Omega organism integration until these status organs are visible: realtime_status."));
    expect(snapshot).toEqual(expect.stringContaining("Task-tree core tools are incomplete"));
  });

  it("passes a requested downstream task-tree route into the synthetic call", async () => {
    const inner = new CapturingProvider();
    const provider = createWorkflowOrganismEntryProvider(inner);
    const response = await provider.generate(requestWithControl({ taskTreeRoute: "elastic" }));

    expect(response.toolCalls?.[0]).toMatchObject({
      name: "run_task_tree",
      arguments: expect.objectContaining({
        route: "elastic",
      }),
    });
  });

  it("synthesizes drive_task_tree from task-tree continuation control", async () => {
    const inner = new CapturingProvider();
    const provider = createWorkflowOrganismEntryProvider(inner);
    const response = await provider.generate(requestWithContinuationControl());

    expect(inner.seen).toBe(0);
    expect(response.toolCalls).toEqual([expect.objectContaining({
      name: "drive_task_tree",
      arguments: {
        latest: true,
        waitMs: 1250,
        maxSteps: 4,
        route: "elastic",
      },
    })]);
  });

  it("suppresses a duplicate drive_task_tree request after deterministic continuation", async () => {
    const provider = createWorkflowOrganismEntryProvider(new DuplicateDriveTaskTreeProvider());
    const response = await provider.generate(requestWithContinuationControl({ alreadyCalled: true }));

    expect(response.toolCalls).toEqual([]);
    expect(response.content).toContain("drive_task_tree already continued");
  });

  it("allows a later scheduled continuation turn after an earlier drive_task_tree in history", async () => {
    const inner = new CapturingProvider();
    const provider = createWorkflowOrganismEntryProvider(inner);
    const response = await provider.generate(requestWithContinuationControl({ previousTurnAlreadyCalled: true }));

    expect(inner.seen).toBe(0);
    expect(response.toolCalls).toEqual([expect.objectContaining({
      name: "drive_task_tree",
      arguments: {
        latest: true,
        waitMs: 1250,
        maxSteps: 4,
        route: "elastic",
      },
    })]);
  });

  it("delegates after run_task_tree has already appeared in the runtime transcript", async () => {
    const inner = new CapturingProvider();
    const provider = createWorkflowOrganismEntryProvider(inner);
    const response = await provider.generate(requestWithControl({ alreadyCalled: true }));

    expect(inner.seen).toBe(1);
    expect(response).toEqual({ content: "delegate reply" });
    expect(inner.requests[0]?.messages.some((message) =>
      message.role === "developer" &&
      typeof message.content === "string" &&
      message.content.includes("OMEGA_WORKFLOW_ROUTE_CONTROL")
    )).toBe(false);
  });

  it("suppresses a duplicate run_task_tree request after deterministic organism entry", async () => {
    const provider = createWorkflowOrganismEntryProvider(new DuplicateRunTaskTreeProvider());
    const response = await provider.generate(requestWithControl({ alreadyCalled: true }));

    expect(response.toolCalls).toEqual([]);
    expect(response.content).toContain("run_task_tree already started");
  });

  it("filters duplicate streamed run_task_tree calls after deterministic organism entry", async () => {
    const provider = createWorkflowOrganismEntryProvider(new DuplicateRunTaskTreeProvider());
    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream!(requestWithControl({ alreadyCalled: true }))) {
      events.push(event);
    }

    expect(events.some((event) => event.kind === "model.stream.tool_call")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      kind: "model.stream.delta",
      content: expect.stringContaining("run_task_tree already started"),
    }));
    expect(events.at(-1)).toMatchObject({
      kind: "model.stream.completed",
      response: { toolCalls: [] },
    });
  });

  it("delegates when run_task_tree is not available", async () => {
    const inner = new CapturingProvider();
    const provider = createWorkflowOrganismEntryProvider(inner);
    const response = await provider.generate(requestWithControl({ includeTool: false }));

    expect(inner.seen).toBe(1);
    expect(response).toEqual({ content: "delegate reply" });
  });
});
