import { describe, expect, it } from "vitest";
import type { JsonObject, ToolResult } from "@omega/core";
import {
  OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  type ChatTaskPlanNode,
} from "./task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import {
  CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL,
  appendTaskTreeReceiptsFromToolResults,
  createTaskTreeReceiptsTool,
  extractTaskTreeReceiptRecordsFromToolResults,
  normalizeTaskTreeReceiptRecords,
  selectTaskTreeReceipt,
  type ChatTaskTreeReceiptRecord,
} from "./task-tree-receipts-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";

const nodes: readonly ChatTaskPlanNode[] = [
  {
    id: "inspect",
    title: "Inspect seams",
    objective: "Inspect reusable chat seams.",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["Seams are identified."],
    expectedEvidence: ["file references"],
  },
  {
    id: "integrate",
    title: "Integrate findings",
    objective: "Integrate the inspection result.",
    role: "integrator",
    lane: "society",
    dependsOn: ["inspect"],
    successCriteria: ["Evidence is used."],
    expectedEvidence: ["background receipt"],
  },
];

const dispatchReceipt: JsonObject = {
  ok: true,
  protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  mode: "tree",
  task: "Wire durable task-tree receipts.",
  rationale: "Research then integrate.",
  nodes: nodes.map((node) => ({
    id: node.id,
    title: node.title,
    objective: node.objective,
    role: node.role,
    lane: node.lane,
    dependsOn: [...node.dependsOn],
    successCriteria: [...node.successCriteria],
    expectedEvidence: [...node.expectedEvidence],
  })),
};

const partialOrganDispatchReceipt: JsonObject = {
  ...dispatchReceipt,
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
};

const incompletePreflightSnapshot = [
  "Available Omega capability stack for this organism turn:",
  "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
  "Latest organism_status preflight audit for this organism turn:",
  "- full capability visible: no.",
  "- task-tree core ready: yes.",
  "- status organs ready: no; missing: framework_status.",
  "- three-lane tools ready: unknown.",
  "- missing task-tree core tools: drive_task_tree.",
  "- Treat missing or false audit fields as planning constraints, not as ready capabilities.",
].join("\n");

const preflightDispatchReceipt: JsonObject = {
  ...dispatchReceipt,
  planningContext: {
    planningIntent: "organism_entry",
    complexitySignals: ["frontier autonomous chat-system work"],
    environmentSnapshot: incompletePreflightSnapshot,
    workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
  },
};

const routePartialDispatchReceipt: JsonObject = {
  ...dispatchReceipt,
  executionCapabilities: {
    taskTreeCoreReady: true,
    threeLaneToolsReady: false,
    advanceToolReady: true,
    coreTools: ["run_task_tree", "drive_task_tree", "inspect_task_tree"],
    distributionTools: ["start_background_task", "run_task_tree_direct"],
    routes: {
      background: {
        available: true,
        tools: ["start_background_task"],
      },
      direct: {
        available: true,
        tools: ["run_task_tree_direct", "run_task_tree", "drive_task_tree", "advance_task_tree", "inspect_task_tree"],
      },
      elastic: {
        available: false,
        tools: [],
      },
      society: {
        available: false,
        tools: [],
      },
    },
  },
};

function dispatchToolResult(content: JsonObject = dispatchReceipt): ToolResult {
  return {
    id: "result-dispatch",
    name: "dispatch_task_tree",
    ok: true,
    content,
  };
}

function runTaskTreeToolResult(content: JsonObject = dispatchReceipt): ToolResult {
  return {
    id: "result-run",
    name: "run_task_tree",
    ok: true,
    content: {
      ok: true,
      mode: "run",
      dispatch: content,
    },
  };
}

describe("task-tree receipt records", () => {
  it("extracts durable records only from successful dispatch_task_tree results", () => {
    const records = extractTaskTreeReceiptRecordsFromToolResults([
      { id: "ignored", name: "inspect_background_tasks", ok: true, content: {} },
      dispatchToolResult(),
      { id: "failed", name: "dispatch_task_tree", ok: false, content: dispatchReceipt, error: "denied" },
    ], {
      turn: 4,
      runId: "run-1",
      createdAt: "2026-06-29T00:00:00.000Z",
    });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      protocol: CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL,
      tool: "dispatch_task_tree",
      turn: 4,
      runId: "run-1",
      resultId: "result-dispatch",
      task: "Wire durable task-tree receipts.",
      nodeCount: 2,
      receipt: dispatchReceipt,
    });
  });

  it("extracts durable records from one-call run_task_tree dispatch receipts", () => {
    const records = extractTaskTreeReceiptRecordsFromToolResults([runTaskTreeToolResult()], {
      turn: 5,
      runId: "run-2",
      createdAt: "2026-06-29T00:02:00.000Z",
    });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      protocol: CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL,
      tool: "dispatch_task_tree",
      turn: 5,
      runId: "run-2",
      resultId: "result-run",
      task: "Wire durable task-tree receipts.",
      nodeCount: 2,
      receipt: dispatchReceipt,
    });
  });

  it("normalizes records by validating embedded dispatch receipts", () => {
    const [record] = extractTaskTreeReceiptRecordsFromToolResults([dispatchToolResult()], {
      turn: 1,
      runId: "run-1",
      createdAt: "2026-06-29T00:00:00.000Z",
    });
    expect(record).toBeDefined();

    const normalized = normalizeTaskTreeReceiptRecords([
      record!,
      { ...record!, id: "" },
      { ...record!, id: "bad-receipt", receipt: { protocol: "wrong" } },
      record!,
    ]);

    expect(normalized.map((item) => item.id)).toEqual([record!.id]);
  });

  it("appends extracted records into a bounded mutable registry", () => {
    const registry = extractTaskTreeReceiptRecordsFromToolResults([dispatchToolResult()], {
      turn: 1,
      runId: "run-1",
      createdAt: "2026-06-29T00:00:00.000Z",
    });

    const appended = appendTaskTreeReceiptsFromToolResults(registry, [dispatchToolResult({
      ...dispatchReceipt,
      task: "Wire later receipts.",
    })], {
      turn: 2,
      runId: "run-2",
      createdAt: "2026-06-29T00:01:00.000Z",
    });

    expect(appended).toHaveLength(1);
    expect(registry.map((record) => record.task)).toEqual([
      "Wire durable task-tree receipts.",
      "Wire later receipts.",
    ]);
    expect(selectTaskTreeReceipt(registry, { latest: true })?.task).toBe("Wire later receipts.");
    expect(selectTaskTreeReceipt(registry, { id: registry[0]!.id })?.task).toBe("Wire durable task-tree receipts.");
    expect(selectTaskTreeReceipt(registry, { id: "missing" })).toBeUndefined();
  });

  it("dedupes tool-boundary and settle-time captures under one per-result identity (DEFECT 2)", () => {
    // chat-command.ts captures dispatch receipts TWICE: at the tool boundary (so mid-turn
    // drive/inspect/receipts calls see them) and again at turn settlement. Both appends use the same
    // `${name}:${id}` runId, so the registry holds ONE record and the settle-time append is a no-op.
    const registry: ChatTaskTreeReceiptRecord[] = [];
    const result = dispatchToolResult();
    const identity = { turn: 3, runId: `${result.name}:${result.id}` };

    const atBoundary = appendTaskTreeReceiptsFromToolResults(registry, [result], identity);
    expect(atBoundary).toHaveLength(1);
    expect(registry).toHaveLength(1);

    const atSettlement = appendTaskTreeReceiptsFromToolResults(registry, [result], identity);
    expect(atSettlement).toHaveLength(0);
    expect(registry).toHaveLength(1);
  });
});

describe("task_tree_receipts tool", () => {
  it("describes durable lane and organ coverage in its model-facing contract", () => {
    const tool = createTaskTreeReceiptsTool({ getReceipts: () => [] });

    expect(tool.description ?? "").toContain("laneMix");
    expect(tool.description ?? "").toContain("organCoverage");
    expect(tool.description ?? "").toContain("preflightAudit");
    expect(tool.description ?? "").toContain("executionCapabilities");
    expect(tool.description ?? "").toContain("without re-planning");
  });

  it("lists receipt summaries and retrieves full receipt details", async () => {
    const records = extractTaskTreeReceiptRecordsFromToolResults([dispatchToolResult()], {
      turn: 4,
      runId: "run-1",
      createdAt: "2026-06-29T00:00:00.000Z",
    });
    const tool = createTaskTreeReceiptsTool({ getReceipts: () => records });

    const list = await tool.execute({}, {} as never) as Record<string, unknown>;
    expect(list).toMatchObject({
      ok: true,
      mode: "list",
      count: 1,
      latest: { id: records[0]!.id, nodeCount: 2 },
    });
    expect(JSON.stringify(list)).not.toContain("\"nodes\"");
    expect(JSON.stringify(list.nextActions)).toContain("drive_task_tree");

    const latest = await tool.execute({ latest: true }, {} as never) as Record<string, unknown>;
    expect(latest).toMatchObject({
      ok: true,
      mode: "detail",
      id: records[0]!.id,
      receipt: dispatchReceipt,
    });
    expect(JSON.stringify(latest.nextActions)).toContain("drive_task_tree");

    const detail = await tool.execute({ id: records[0]!.id }, {} as never) as Record<string, unknown>;
    expect(detail).toMatchObject({
      ok: true,
      mode: "detail",
      receipt: dispatchReceipt,
    });
  });

  it("preserves execution route capabilities in list and detail receipts", async () => {
    const records = extractTaskTreeReceiptRecordsFromToolResults([dispatchToolResult(routePartialDispatchReceipt)], {
      turn: 6,
      runId: "run-routes",
      createdAt: "2026-06-29T00:03:00.000Z",
    });
    const tool = createTaskTreeReceiptsTool({ getReceipts: () => records });

    const list = await tool.execute({}, {} as never) as Record<string, unknown>;

    expect(list).toMatchObject({
      ok: true,
      mode: "list",
      receipts: [
        {
          id: records[0]!.id,
          executionCapabilities: {
            taskTreeCoreReady: true,
            threeLaneToolsReady: false,
            advanceToolReady: true,
            routes: {
              background: { available: true, tools: ["start_background_task"] },
              direct: {
                available: true,
                tools: ["run_task_tree_direct", "run_task_tree", "drive_task_tree", "advance_task_tree", "inspect_task_tree"],
              },
              elastic: { available: false, tools: [] },
              society: { available: false, tools: [] },
            },
          },
        },
      ],
      latest: {
        id: records[0]!.id,
        executionCapabilities: {
          threeLaneToolsReady: false,
          routes: {
            background: { available: true },
            direct: { available: true },
            elastic: { available: false },
            society: { available: false },
          },
        },
      },
    });
    expect(JSON.stringify(list)).not.toContain("\"nodes\"");
    expect(JSON.stringify(list.nextActions)).toContain("partial executable route capability");
    expect(JSON.stringify(list.nextActions)).toContain("do not claim full Omega organism execution");

    const detail = await tool.execute({ latest: true }, {} as never) as Record<string, unknown>;

    expect(detail).toMatchObject({
      ok: true,
      mode: "detail",
      executionCapabilities: {
        taskTreeCoreReady: true,
        threeLaneToolsReady: false,
        routes: {
          background: { available: true },
          direct: { available: true },
          elastic: { available: false },
          society: { available: false },
        },
      },
      receipt: routePartialDispatchReceipt,
    });
    expect(JSON.stringify(detail.nextActions)).toContain("partial executable route capability");
  });

  it("summarizes durable organ coverage without exposing raw nodes in receipt lists", async () => {
    const records = extractTaskTreeReceiptRecordsFromToolResults([dispatchToolResult(partialOrganDispatchReceipt)], {
      turn: 6,
      runId: "run-organs",
      createdAt: "2026-06-29T00:03:00.000Z",
    });
    const tool = createTaskTreeReceiptsTool({ getReceipts: () => records });

    const list = await tool.execute({}, {} as never) as Record<string, unknown>;

    expect(list).toMatchObject({
      ok: true,
      mode: "list",
      receipts: [
        {
          id: records[0]!.id,
          nodeCount: 2,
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
        },
      ],
      latest: {
        id: records[0]!.id,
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
      },
    });
    expect(JSON.stringify(list)).not.toContain("\"nodes\"");
    expect(JSON.stringify(list.nextActions)).toContain("Lane mix is partial");
    expect(JSON.stringify(list.nextActions)).toContain("direct lane evidence");
    expect(JSON.stringify(list.nextActions)).toContain("Organ coverage is partial");
    expect(JSON.stringify(list.nextActions)).toContain("runtime organs");

    const detail = await tool.execute({ latest: true }, {} as never) as Record<string, unknown>;

    expect(detail).toMatchObject({
      ok: true,
      mode: "detail",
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
      receipt: partialOrganDispatchReceipt,
    });
    expect(JSON.stringify(detail.nextActions)).toContain("Lane mix is partial");
    expect(JSON.stringify(detail.nextActions)).toContain("do not claim full-stack Omega organism coverage");
  });

  it("preserves organism_status preflight audit guards in list and detail receipts", async () => {
    const records = extractTaskTreeReceiptRecordsFromToolResults([dispatchToolResult(preflightDispatchReceipt)], {
      turn: 7,
      runId: "run-preflight",
      createdAt: "2026-06-29T00:04:00.000Z",
    });
    const tool = createTaskTreeReceiptsTool({ getReceipts: () => records });

    const list = await tool.execute({}, {} as never) as Record<string, unknown>;

    expect(list).toMatchObject({
      ok: true,
      mode: "list",
      receipts: [
        {
          id: records[0]!.id,
          preflightAudit: {
            clean: false,
            fullCapabilityVisible: "no",
            taskTreeCoreReady: "yes",
            statusOrgansReady: "no",
            threeLaneToolsReady: "unknown",
            missingStatusOrgans: ["framework_status"],
            missingCoreTools: ["drive_task_tree"],
          },
          workstreamContract: {
            protocol: "omega-chat-organism-workstream-contract/v0",
            parallelRoadmapRun: {
              roadmapNodeId: "roadmap-workstream",
              runStatusNodeId: "benchmark-workstream",
            },
          },
        },
      ],
      latest: {
        id: records[0]!.id,
        preflightAudit: {
          clean: false,
          fullCapabilityVisible: "no",
        },
        workstreamContract: {
          protocol: "omega-chat-organism-workstream-contract/v0",
        },
      },
    });
    expect(JSON.stringify(list)).not.toContain("\"nodes\"");
    expect(JSON.stringify(list.nextActions)).toContain("organism_status preflight audit is incomplete");
    expect(JSON.stringify(list.nextActions)).toContain("Do not claim full Omega organism readiness");

    const detail = await tool.execute({ latest: true }, {} as never) as Record<string, unknown>;

    expect(detail).toMatchObject({
      ok: true,
      mode: "detail",
      preflightAudit: {
        clean: false,
        details: [
          "full capability visible: no",
          "status organs ready: no; missing: framework_status",
          "three-lane tools ready: unknown",
          "missing task-tree core tools: drive_task_tree",
        ],
      },
      receipt: preflightDispatchReceipt,
      workstreamContract: {
        protocol: "omega-chat-organism-workstream-contract/v0",
      },
    });
    expect(JSON.stringify(detail.nextActions)).toContain("organism_status preflight audit is incomplete");
  });
});
