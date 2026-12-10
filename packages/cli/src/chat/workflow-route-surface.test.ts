import { describe, expect, it } from "vitest";
import { createWorkflowRouteSlashCommand } from "./workflow-route-surface.js";
import { commandMatches } from "../chat-slash-registry.js";
import type { ChatWorkflowRouteOverride } from "./workflow-route-override.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

describe("workflow route slash surface", () => {
  it("inspects and sets route mode without queuing a model turn", async () => {
    const out = capture();
    let mode: ChatWorkflowRouteOverride = "auto";
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => mode,
      setMode: (next) => { mode = next; },
      societyRoutesViaTaskTree: true,
    });

    await command.run("/route organism", { pendingTurnInput: undefined });

    expect(mode).toBe("organism");
    expect(out.text()).toContain("route set: organism - full Omega task tree; its society steps run as an elastic team");
    expect(out.text()).toContain("options: elastic | auto | direct | organism | society");
    expect(out.text()).toContain("line mode: society and elastic plan your request with the task tree");
  });

  it("honors /society-mode as a line-mode alias so the /society CTA no longer dead-ends", async () => {
    const out = capture();
    let mode: ChatWorkflowRouteOverride = "auto";
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => mode,
      setMode: (next) => { mode = next; },
      societyRoutesViaTaskTree: true,
    });

    expect(commandMatches(command, "/society-mode elastic")).toBe(true);
    await command.run("/society-mode elastic", { pendingTurnInput: undefined });
    expect(mode).toBe("elastic");
  });

  it("treats generic multi-agent route language as elastic by default", async () => {
    const out = capture();
    let mode: ChatWorkflowRouteOverride = "auto";
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => mode,
      setMode: (next) => { mode = next; },
      societyRoutesViaTaskTree: true,
    });

    await command.run("/route multi-agent", { pendingTurnInput: undefined });

    expect(mode).toBe("elastic");
    expect(out.text()).toContain("route set: elastic - recommended adaptive team route");
    expect(out.text()).not.toContain("fixed-roster multi-agent");
  });

  it("emits structured receipts and rejects unknown modes", async () => {
    const out = capture();
    let mode: ChatWorkflowRouteOverride = "auto";
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: true,
      getMode: () => mode,
      setMode: (next) => { mode = next; },
      societyRoutesViaTaskTree: true,
    });

    await command.run("/routing elastic --json", { pendingTurnInput: undefined });
    await command.run("/route nope --json", { pendingTurnInput: undefined });

    const lines = out.text().trim().split("\n").map((line) => JSON.parse(line));
    expect(lines[0].workflowRoute).toMatchObject({
      protocol: "omega-chat-workflow-route-control/v0",
      changed: true,
      mode: "elastic",
      execution: { modelTurn: false, pendingTurnQueued: false },
    });
    expect(lines[1].workflowRouteError).toMatchObject({
      protocol: "omega-chat-workflow-route-error/v0",
      requested: "nope",
      valid: expect.arrayContaining(["auto", "direct", "organism", "society", "elastic"]),
    });
  });

  it("threads latest workflow cockpit evidence through route controls and errors", async () => {
    const out = capture();
    let mode: ChatWorkflowRouteOverride = "auto";
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => mode,
      setMode: (next) => { mode = next; },
      getLastReceipt: workflowRouteControlReceipt,
      societyRoutesViaTaskTree: true,
    });

    await command.run("/route society --json", { pendingTurnInput: undefined });
    await command.run("/route nope --json", { pendingTurnInput: undefined });
    await command.run("/route elastic", { pendingTurnInput: undefined });
    await command.run("/route nope", { pendingTurnInput: undefined });

    const jsonLines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as {
        workflowRoute?: { workflow?: { summary: string; blocker?: string; last: { available: boolean } }; execution: { modelTurn: boolean; pendingTurnQueued: boolean } };
        workflowRouteError?: { workflow?: { summary: string; blocker?: string; last: { available: boolean } }; execution: { modelTurn: boolean; pendingTurnQueued: boolean } };
      });
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /route --json before changing route control.",
      blocker: "needs setup: next action Inspect /route --json before changing route control.",
      last: { available: true },
    };
    expect(jsonLines[0]!.workflowRoute?.workflow).toMatchObject(expectedWorkflow);
    expect(jsonLines[0]!.workflowRoute?.execution).toMatchObject({
      modelTurn: false,
      pendingTurnQueued: false,
    });
    expect(jsonLines[1]!.workflowRouteError?.workflow).toMatchObject(expectedWorkflow);
    expect(jsonLines[1]!.workflowRouteError?.execution).toMatchObject({
      modelTurn: false,
      pendingTurnQueued: false,
    });
    expect(out.text()).toContain("workflow: needs setup: next action Inspect /route --json before changing route control.");
    expect(out.text()).toContain("Workflow: needs setup: next action Inspect /route --json before changing route control.");
  });

  it("inspects an unavailable last workflow receipt without queuing a model turn", async () => {
    const out = capture();
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => "auto",
      setMode: () => {},
      getLastReceipt: () => undefined,
      societyRoutesViaTaskTree: true,
    });

    await command.run("/route last --json", { pendingTurnInput: undefined });

    const receipt = JSON.parse(out.text()).workflowRouteReceipt;
    expect(receipt).toMatchObject({
      protocol: "omega-chat-workflow-route-receipt-inspection/v0",
      command: "/route",
      selector: "last",
      available: false,
      summary: ["no settled workflow route receipt yet"],
      execution: {
        modelTurn: false,
        pendingTurnQueued: false,
        affectsFutureTurns: false,
      },
    });
  });

  it("summarizes the last workflow receipt for operator inspection", async () => {
    const out = capture();
    const lastReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "multi-step implementation",
        signalCount: 2,
        signals: ["multi-file implementation", "tests"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      taskTreeRoute: "auto",
      workstreamContract: organismEntryWorkstreamContract(),
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status",
          ok: true,
          fullCapabilityVisible: true,
          taskTreeCoreReady: true,
          statusOrgansReady: true,
          threeLaneToolsReady: true,
          nextActions: [
            "Keep organism_status clean before claiming full Omega readiness.",
          ],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "drive_task_tree",
          resultId: "tool-result-1",
          ok: true,
          phase: "drive",
          stopReason: "drive_background_started",
          dispatchStartedCount: 3,
          driveStepCount: 4,
          directStepCount: 1,
          societyStepCount: 1,
          elasticStepCount: 1,
          driveComplete: false,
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
          organCoverage: {
            coveredNodeCount: 4,
            coveredOrgans: ["external research", "runtime organs", "capability map", "connector apps"],
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            connectorAppNodeCount: 1,
            fullStackOrganCoverage: true,
          },
          planningContext: {
            planningIntent: "organism_entry",
            complexitySignalCount: 1,
            complexitySignals: ["frontier autonomous chat-system work"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 240,
            environmentCapabilities: ["organism control plane", "task-tree orchestration", "memory"],
            workstreamContract: organismEntryWorkstreamContract(),
          },
          parallelTeamRoutes: [{
            nodeId: "integrate",
            title: "Integrate workstreams",
            parallelTeams: [
              "roadmap/component workstream evidence synthesis",
              "memory workstream evidence synthesis",
            ],
          }],
          parallelTeamExecutions: [{
            nodeId: "integrate",
            title: "Integrate workstreams",
            parallelTeams: [
              "roadmap/component workstream evidence synthesis",
              "memory workstream evidence synthesis",
            ],
          }],
          continuation: {
            event: "task-tree:background:done",
            scheduleWhen: "on-event task-tree:background:done",
            prompt: "Continue the latest Omega task tree.",
            approvalRequired: true,
            driveLatest: true,
            driveRoute: "auto",
          },
          nextActions: [
            "Use drive_task_tree with this dispatch receipt, or latest:true in a later turn, to continue unblocked background and society/elastic nodes without re-planning.",
          ],
        },
      },
    };
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => "auto",
      setMode: () => {},
      getLastReceipt: () => lastReceipt,
      societyRoutesViaTaskTree: true,
    });

    await command.run("/route receipt", { pendingTurnInput: undefined });

    expect(out.text()).toContain("route receipt:");
    expect(out.text()).toContain("route: organism (classifier)");
    expect(out.text()).toContain("classifier: organism; 2 signal(s); multi-step implementation");
    expect(out.text()).toContain("suggested tool: run_task_tree");
    expect(out.text()).toContain("workstream contract: implementation-before-review roadmap-workstream+benchmark-workstream roadmap/component+memory+runtime no benchmark modules");
    expect(out.text().match(/workstream contract:/g) ?? []).toHaveLength(1);
    expect(out.text()).toContain("organism-status: called yes; ok yes; full capability yes; status organs yes; three lanes yes; next action Keep organism_status clean before claiming full Omega readiness.");
    expect(out.text()).toContain("organism: lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1");
    expect(out.text()).toContain("task-tree: expected yes; called yes; tool drive_task_tree; phase drive; stop drive_background_started; dispatch 3; drive 4; direct 1; elastic 1; society 1");
    expect(out.text()).toContain("lanes: background 2; society 1; direct 1; nodes 4; full mix yes");
    expect(out.text()).toContain("organs: external research 1; runtime organs 1; capability map 1; connector apps 1; covered 4; full-stack organs yes");
    expect(out.text()).toContain("parallel society executed: integrate 2 teams");
    expect(out.text()).toContain("parallel society: integrate 2 teams");
    expect(out.text()).toContain("planning: intent organism_entry; signals 1; snapshot 240 chars; capabilities organism control plane,task-tree orchestration,memory");
    expect(out.text()).toContain("operator commands: /task-tree drive --route auto --wait-ms 1500 --max-steps 3 · /task-tree --json · /route last --json");
    expect(out.text()).toContain("continuation: task-tree:background:done; schedule on-event task-tree:background:done; approval required");
    expect(out.text()).toContain("task-tree next: next action Use drive_task_tree with this dispatch receipt, or latest:true in a later turn, to continue unblocked background and society/elastic nodes without re-planning.");
  });

  it("summarizes merge-pending workflow receipt next action", async () => {
    const out = capture();
    const lastReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "multi-step implementation",
        signalCount: 2,
        signals: ["multi-file implementation", "tests"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      taskTreeRoute: "auto",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          phase: "drive",
          stopReason: "drive_merge_pending",
          driveStepCount: 2,
          driveComplete: false,
          mergePendingNodeIds: ["implement"],
          mergePendingTaskIds: ["bg-implement"],
          mergeRequestTool: "request_background_merge",
        },
      },
    };
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => "auto",
      setMode: () => {},
      getLastReceipt: () => lastReceipt,
      societyRoutesViaTaskTree: true,
    });

    await command.run("/route last", { pendingTurnInput: undefined });

    expect(out.text()).toContain("merge pending implement");
    expect(out.text()).toContain("operator commands: /merge-task bg-implement · /task-tree --json · /route last --json");
    expect(out.text()).toContain("merge review: call request_background_merge with id bg-implement");
  });

  it("summarizes task-tree preflight audit issues from workflow receipts", async () => {
    const out = capture();
    const lastReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "frontier full-stack work",
        signalCount: 3,
        signals: ["frontier", "tools", "society"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      taskTreeRoute: "auto",
      execution: {
        modelTurn: true,
        suggestedTool: "drive_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "drive_task_tree",
          resultId: "drive-1",
          ok: true,
          phase: "drive",
          stopReason: "complete",
          driveComplete: true,
          laneMix: {
            nodeCount: 4,
            lanes: ["researcher", "coder", "society", "direct"],
            researcherLaneCount: 1,
            coderLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 2,
            fullOrganismLaneMix: true,
          },
          organCoverage: {
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            fullStackOrganCoverage: true,
          },
          preflightAudit: {
            clean: false,
            fullCapabilityVisible: "no",
            taskTreeCoreReady: "yes",
            statusOrgansReady: "no",
            threeLaneToolsReady: "unknown",
            missingStatusOrgans: ["framework_status"],
            missingCoreTools: [],
            nextActions: [
              "Do not claim full Omega organism integration until these status organs are visible: framework_status.",
            ],
            details: ["full capability visible: no"],
          },
          executionCapabilities: {
            taskTreeCoreReady: true,
            threeLaneToolsReady: false,
            advanceToolReady: true,
            routes: {
              background: { available: true, tools: ["advance_task_tree"] },
              direct: { available: true, tools: ["run_task_tree_direct"] },
              elastic: { available: false, tools: [] },
              society: { available: false, tools: [] },
            },
          },
        },
        memberTools: [{
          family: "elastic",
          toolName: "file_search",
          resultId: "elastic-search",
          ok: true,
        }],
      },
    };
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => "auto",
      setMode: () => {},
      getLastReceipt: () => lastReceipt,
      societyRoutesViaTaskTree: true,
    });

    await command.run("/route last", { pendingTurnInput: undefined });

    expect(out.text()).toContain("organism: lanes full; organs full; control plane yes; society evidence yes; routes partial; preflight audit no");
    expect(out.text()).toContain("preflight: full capability no; task-tree yes; status organs no; three-lane unknown; missing status framework_status; clean no; next action Do not claim full Omega organism integration until these status organs are visible: framework_status.");
    expect(out.text()).toContain("route capability: background yes; direct yes; elastic no; society no");
  });

  it("summarizes request_background_merge execution", async () => {
    const out = capture();
    const lastReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "direct",
      source: "operator",
      classifier: {
        route: "direct",
        reason: "operator requested merge",
        signalCount: 0,
        signals: [],
      },
      routeControl: false,
      execution: {
        modelTurn: true,
        taskTree: {
          expected: false,
          toolCalled: false,
        },
        mergeReview: {
          requested: true,
          toolCalled: true,
          toolName: "request_background_merge",
          resultId: "merge-review-result",
          ok: true,
          taskId: "bg-1",
          artifactId: "artifact-bg-1",
          mode: "main_governed_turn",
          mergeCommand: "/merge-task bg-1",
        },
      },
    };
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => "auto",
      setMode: () => {},
      getLastReceipt: () => lastReceipt,
      societyRoutesViaTaskTree: true,
    });

    await command.run("/route receipt", { pendingTurnInput: undefined });

    expect(out.text()).toContain("merge-review: requested; called yes; tool request_background_merge; task bg-1; artifact artifact-bg-1; ok yes");
  });

  it("summarizes member tool evidence in the last workflow receipt", async () => {
    const out = capture();
    const lastReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "society",
      source: "operator",
      classifier: {
        route: "organism",
        reason: "operator requested fixed society",
        signalCount: 2,
        signals: ["society", "tools"],
        suggestedTool: "run_task_tree",
      },
      routeControl: true,
      taskTreeRoute: "society",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
        },
        memberTools: [
          {
            family: "society",
            toolName: "file_search",
            resultId: "society-m1-search",
            ok: true,
            memberId: "m1",
          },
          {
            family: "society",
            toolName: "file_search",
            resultId: "society-m2-search",
            ok: true,
            memberId: "m2",
          },
        ],
      },
    };
    const command = createWorkflowRouteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getMode: () => "auto",
      setMode: () => {},
      getLastReceipt: () => lastReceipt,
      societyRoutesViaTaskTree: true,
    });

    await command.run("/route last", { pendingTurnInput: undefined });

    expect(out.text()).toContain("member tools: society:file_search x2 ok");
  });
});

function workflowRouteControlReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "route control needs current organism evidence",
      signalCount: 3,
      signals: ["route", "society", "task distribution"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-route-control",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /route --json before changing route control."],
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
      },
    },
  };
}
