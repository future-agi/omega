import { describe, expect, it } from "vitest";
import {
  buildChatOrganismCockpit,
  formatChatOrganismCockpit,
} from "./organism-cockpit.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const WORKFLOW_RECEIPT: ChatWorkflowTurnReceipt = {
  protocol: "omega-chat-workflow-turn-receipt/v0",
  routeMode: "organism",
  source: "classifier",
  classifier: {
    route: "organism",
    reason: "frontier implementation",
    signalCount: 3,
    signals: ["frontier", "tools", "society"],
    suggestedTool: "run_task_tree",
  },
  routeControl: true,
  taskTreeRoute: "elastic",
  execution: {
    modelTurn: true,
    suggestedTool: "run_task_tree",
    taskTree: {
      expected: true,
      toolCalled: true,
      toolName: "drive_task_tree",
      phase: "drive",
      stopReason: "background-started",
      dispatchStartedCount: 2,
      elasticStepCount: 1,
      laneMix: {
        nodeCount: 4,
        lanes: ["researcher", "coder", "direct", "society"],
        researcherLaneCount: 1,
        coderLaneCount: 1,
        societyLaneCount: 1,
        directLaneCount: 1,
        backgroundLaneCount: 2,
        fullOrganismLaneMix: true,
      },
    },
    memberTools: [
      {
        family: "elastic",
        toolName: "run_task_tree_elastic",
        resultId: "elastic-1",
        ok: true,
      },
    ],
  },
};

const PARKED_WORKFLOW_RECEIPT: ChatWorkflowTurnReceipt = {
  ...WORKFLOW_RECEIPT,
  execution: {
    ...WORKFLOW_RECEIPT.execution,
    taskTree: {
      ...WORKFLOW_RECEIPT.execution.taskTree,
      phase: "tree",
      stopReason: "background-started",
      driveComplete: false,
      continuation: {
        event: "task-tree:background:done",
        scheduleWhen: "task-tree:background:done",
        prompt: "Continue the existing task tree.",
        approvalRequired: true,
        driveLatest: true,
        driveRoute: "elastic",
        driveWaitMs: 1500,
        driveMaxSteps: 3,
      },
      nextActions: [
        "Use drive_task_tree with latest:true to continue background, direct, and society nodes without replanning.",
      ],
    },
  },
};

const ELASTIC_ONLY_WORKFLOW_RECEIPT: ChatWorkflowTurnReceipt = {
  ...WORKFLOW_RECEIPT,
  execution: {
    ...WORKFLOW_RECEIPT.execution,
    taskTree: {
      ...WORKFLOW_RECEIPT.execution.taskTree,
      elasticStepCount: 1,
      societyStepCount: 0,
      laneMix: {
        nodeCount: 3,
        lanes: ["researcher", "coder", "direct"],
        researcherLaneCount: 1,
        coderLaneCount: 1,
        societyLaneCount: 0,
        directLaneCount: 1,
        backgroundLaneCount: 2,
        fullOrganismLaneMix: false,
      },
    },
    memberTools: [
      {
        family: "elastic",
        toolName: "run_task_tree_elastic",
        resultId: "elastic-1",
        ok: true,
      },
    ],
  },
};

describe("organism cockpit", () => {
  it("summarizes full organism route, task distribution, and elastic society evidence", () => {
    const cockpit = buildChatOrganismCockpit({
      sourceCommand: "/now --json",
      setupConfigured: true,
      backgroundTasks: 0,
      pinnedContexts: 2,
      workflowReceipt: WORKFLOW_RECEIPT,
    });

    expect(cockpit).toEqual(expect.objectContaining({
      protocol: "omega-chat-organism-cockpit/v0",
      status: "full-organism-proven",
      nextCommand: "/route last --json",
      routeControl: {
        command: "/route elastic|auto|direct|organism|society",
        startOrganism: "/workflow organism",
        startElastic: "/workflow elastic",
        inspectLast: "/route last --json",
      },
    }));
    expect(cockpit.laneEvidence).toEqual(expect.objectContaining({
      lastReceiptAvailable: true,
      fullLaneMix: true,
      backgroundEvidence: true,
      directEvidence: true,
      societyEvidence: true,
      elasticEvidence: true,
      routeMode: "organism",
      taskTreeRoute: "elastic",
    }));
    expect(cockpit.routeReadiness).toEqual({
      protocol: "omega-chat-organism-route-readiness/v0",
      status: "proven",
      missing: [],
      nextProofCommand: "/route last --json",
      proofCommands: ["/route last --json", "/task-tree --json", "/components --json"],
      summary: "direct, background, fixed society, elastic society, and integrated lane mix are proven",
    });
    expect(cockpit.lanes.map((lane) => [lane.id, lane.status])).toEqual([
      ["background", "proven"],
      ["direct", "proven"],
      ["society", "proven"],
      ["elastic", "proven"],
      ["integration", "proven"],
    ]);
    expect(cockpit.commandMap).toEqual(expect.objectContaining({
      distribute: ["/task-tree run <task> --route elastic", "/task-tree drive --route elastic", "/tasks --json", "/merge-task <id>"],
      society: ["/society --json", "/society-mode elastic", "/agents --json"],
      memoryAndTools: ["/memory --json", "/learned --json", "/capabilities --json", "/tools --json", "/mcp list --json"],
      proofAndRuntime: ["harness_status", "/framework --json", "/why --json"],
      componentAudit: ["/components --json", "/readiness --json", "/release matrix --json"],
      realtimeAndSafety: ["/realtime --json", "/permissions --json", "/sandbox --json"],
    }));
    expect(cockpit.organs.map((organ) => [organ.id, organ.command])).toEqual([
      ["workflow", "/route last --json"],
      ["task-distribution", "/task-tree --json"],
      ["society", "/society --json"],
      ["memory-context", "/memory --json"],
      ["tools-mcp", "/capabilities --json"],
      ["harness-proof", "harness_status"],
      ["framework-runtime", "/framework --json"],
      ["component-audit", "/components --json"],
      ["realtime", "/realtime --json"],
      ["safety", "/permissions --json"],
    ]);
    expect(formatChatOrganismCockpit(cockpit).join("\n")).toContain("lanes background:proven | direct:proven | society:proven | elastic:proven | integration:proven");
    expect(formatChatOrganismCockpit(cockpit).join("\n")).toContain("readiness proven next=/route last --json missing=none");
    expect(formatChatOrganismCockpit(cockpit).join("\n")).toContain("harness-proof:harness_status");
  });

  it("turns missing fixed-society evidence into a society proof route", () => {
    const cockpit = buildChatOrganismCockpit({
      sourceCommand: "/now --json",
      setupConfigured: true,
      backgroundTasks: 0,
      pinnedContexts: 2,
      workflowReceipt: ELASTIC_ONLY_WORKFLOW_RECEIPT,
    });

    expect(cockpit.status).toBe("workflow-evidence-partial");
    expect(cockpit.nextCommand).toBe("/workflow society");
    expect(cockpit.routeReadiness).toEqual({
      protocol: "omega-chat-organism-route-readiness/v0",
      status: "partial",
      missing: ["society", "integration"],
      nextProofCommand: "/workflow society",
      proofCommands: ["/workflow society", "/workflow elastic", "/route last --json", "/task-tree --json"],
      summary: "missing fixed society, single-receipt full lane mix evidence",
    });
    expect(formatChatOrganismCockpit(cockpit).join("\n")).toContain(
      "readiness partial next=/workflow society missing=society,integration - missing fixed society, single-receipt full lane mix evidence",
    );
  });

  it("uses elastic society as the first proof route when no workflow receipt exists", () => {
    const cockpit = buildChatOrganismCockpit({
      sourceCommand: "/home --json",
      setupConfigured: true,
      backgroundTasks: 0,
      pinnedContexts: 0,
    });

    expect(cockpit.status).toBe("ready-for-organism-turn");
    expect(cockpit.nextCommand).toBe("/workflow elastic");
    expect(cockpit.headline).toBe("route the next complex task through the recommended elastic team");
    expect(cockpit.commandMap.start).toEqual([
      "/workflow elastic",
      "/workflow organism",
      "/route elastic|auto|direct|organism|society",
    ]);
    expect(cockpit.routeReadiness).toEqual({
      protocol: "omega-chat-organism-route-readiness/v0",
      status: "no-receipt",
      missing: ["background", "direct", "society", "elastic", "integration"],
      nextProofCommand: "/workflow elastic",
      proofCommands: ["/workflow elastic", "/workflow organism", "/workflow society", "/route last --json"],
      summary: "no settled workflow receipt yet; start with the elastic society route",
    });
    expect(formatChatOrganismCockpit(cockpit).join("\n")).toContain(
      "ready-for-organism-turn next=/workflow elastic - route the next complex task through the recommended elastic team",
    );
    expect(formatChatOrganismCockpit(cockpit).join("\n")).toContain(
      "route /route elastic|auto|direct|organism|society | start /workflow elastic | organism /workflow organism",
    );
  });

  it("routes parked task-tree continuations to runnable drive commands", () => {
    const cockpit = buildChatOrganismCockpit({
      sourceCommand: "/now --json",
      setupConfigured: true,
      backgroundTasks: 0,
      pinnedContexts: 2,
      workflowReceipt: PARKED_WORKFLOW_RECEIPT,
    });

    expect(cockpit.nextCommand).toBe("/task-tree drive --route elastic --wait-ms 1500 --max-steps 3");
    expect(formatChatOrganismCockpit(cockpit).join("\n")).toContain(
      "next=/task-tree drive --route elastic --wait-ms 1500 --max-steps 3",
    );
  });

  it("routes first-run sessions to onboarding before organism execution", () => {
    const cockpit = buildChatOrganismCockpit({
      sourceCommand: "/home --json",
      setupConfigured: false,
      backgroundTasks: 0,
      pinnedContexts: 0,
    });

    expect(cockpit.status).toBe("setup-required");
    expect(cockpit.nextCommand).toBe("/onboarding --json");
    expect(cockpit.routeReadiness).toEqual(expect.objectContaining({
      status: "setup-required",
      nextProofCommand: "/onboarding --json",
    }));
    expect(cockpit.lanes.every((lane) => lane.status === "setup-required")).toBe(true);
    expect(cockpit.organs.every((organ) => organ.status === "needs-setup")).toBe(true);
  });

  it("routes active background work to task-tree inspection", () => {
    const cockpit = buildChatOrganismCockpit({
      sourceCommand: "/now --json",
      setupConfigured: true,
      backgroundTasks: 2,
      pinnedContexts: 1,
    });

    expect(cockpit.status).toBe("active-distribution");
    expect(cockpit.nextCommand).toBe("/task-tree --json");
    expect(cockpit.lanes.find((lane) => lane.id === "background")).toEqual(expect.objectContaining({
      status: "active",
      command: "/tasks --json",
    }));
  });
});
