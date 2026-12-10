import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { organismEntryWorkstreamContract } from "../../task-tree-planning-intent.js";
import type { ChatWorkflowTurnReceipt } from "../../workflow-turn-receipt.js";
import { defaultTuiTheme } from "../theme.js";
import { WorkflowReceiptPanel, workflowReceiptPanelLines } from "./WorkflowReceiptPanel.js";

function plain(frame: string): string {
  // eslint-disable-next-line no-control-regex
  return frame.replace(/\[[0-9;]*m/g, "");
}

function receipt(overrides: Partial<ChatWorkflowTurnReceipt> = {}): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "3 organism signals meet threshold 2",
      signalCount: 3,
      signals: ["multi-file", "memory", "society"],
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
        stopReason: "background-started",
        dispatchStartedCount: 2,
        driveStepCount: 1,
        continuation: {
          event: "task-tree:background:done",
          scheduleWhen: "on-event task-tree:background:done",
          prompt: "Continue the latest Omega task tree.",
          approvalRequired: true,
          driveLatest: true,
          driveRoute: "auto",
        },
      },
    },
    ...overrides,
  };
}

describe("WorkflowReceiptPanel", () => {
  it("renders compact task-tree settlement evidence without dumping JSON", () => {
    const frame = plain(render(
      <WorkflowReceiptPanel theme={defaultTuiTheme} receipt={receipt()} />
    ).lastFrame() ?? "");

    expect(frame).toContain("◇ how this ran");
    expect(frame).toContain("in progress · /task-tree drive --route auto --wait-ms 1500 --max-steps 3");
    expect(frame).toContain("route      planned tasks · classifier");
    expect(frame).toContain("routing    multi-step · 3 signals");
    expect(frame).toContain("plan       called · run_task_tree · route auto (compat)");
    expect(frame).toContain("operator   /task-tree drive --route auto --wait-ms 1500 --max-steps 3 · /task-tree --json ·");
    expect(frame).toContain("/route last --json");
    expect(frame).toContain("continue   on task-tree:background:done · schedule approval · drive latest · route auto (compat)");
    expect(frame).not.toContain("omega-chat-workflow-turn-receipt");
  });

  it("renders elastic society settlement evidence when present", () => {
    const elastic: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "elastic",
      source: "operator",
      classifier: {
        route: "organism",
        reason: "operator override",
        signalCount: 2,
        signals: ["society", "elastic"],
        suggestedTool: "run_task_tree",
      },
      routeControl: false,
      execution: {
        modelTurn: true,
        taskTree: { expected: false, toolCalled: false },
        society: {
          expected: true,
          engaged: true,
          route: "elastic",
          nodeCount: 4,
          totalAgents: 6,
          totalTools: 3,
          finalTextChars: 1200,
          inputTokens: 900,
          outputTokens: 240,
        },
      },
    };

    const frame = plain(render(
      <WorkflowReceiptPanel theme={defaultTuiTheme} receipt={elastic} />
    ).lastFrame() ?? "");

    expect(frame).toContain("done · 6-agent team");
    expect(frame).toContain("route      auto team · operator");
    expect(frame).toContain("plan       not expected");
    expect(frame).toContain("agents     auto team · 6 agents · 3 tools · 1200 chars · 900 in/240 out");
  });

  it("exposes rows for app-level composition tests", () => {
    const rows = workflowReceiptPanelLines(receipt());
    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "operator",
      "continue",
    ]);
    expect(rows.find((line) => line.label === "plan")?.value).toBe(
      "called · run_task_tree · route auto (compat) · drive · background-started · 2 dispatched · 1 drive steps",
    );
    expect(rows.find((line) => line.label === "operator")?.value).toBe(
      "/task-tree drive --route auto --wait-ms 1500 --max-steps 3 · /task-tree --json · /route last --json",
    );
  });

  it("renders organism status audit evidence when present", () => {
    const rows = workflowReceiptPanelLines(receipt({
      execution: {
        ...receipt().execution,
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
            "Do not claim full Omega organism readiness until the status audit is clean.",
          ],
        },
      },
    }));

    expect(rows.map((line) => line.label)).toContain("status");
    expect(rows.find((line) => line.label === "status")?.value).toBe(
      "ok · full yes · organs ready · lanes ready · next action Do not claim full Omega organism readiness until the status audit is clean.",
    );
  });

  it("renders task-tree preflight audit evidence when present", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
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
        },
      },
    });

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "coverage",
      "checks",
      "operator",
      "continue",
    ]);
    expect(rows.find((line) => line.label === "coverage")?.value).toContain("preflight audit no");
    expect(rows.find((line) => line.label === "checks")?.value).toBe(
      "full capability no · task-tree yes · status organs no · three-lane unknown · missing status framework_status · clean no · next action Do not claim full Omega organism integration until these status organs are visible: framework_status.",
    );
  });

  it("renders task-tree route execution capabilities when present", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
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
      },
    });

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "coverage",
      "routes",
      "operator",
      "continue",
    ]);
    expect(rows.find((line) => line.label === "coverage")?.value).toContain("routes partial");
    expect(rows.find((line) => line.label === "routes")?.value).toBe(
      "background yes · direct yes · elastic no · society no",
    );
  });

  it("renders unfinished task-tree next actions as an operator-visible panel row", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
          toolName: "dispatch_task_tree",
          phase: "tree",
          dispatchStartedCount: 1,
          nextActions: [
            "Use drive_task_tree with latest:true to continue background, direct, and society nodes without replanning.",
            "Inspect /task-tree --json before final synthesis.",
          ],
        },
      },
    });

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "next",
      "operator",
      "continue",
    ]);
    expect(rows.find((line) => line.label === "next")?.value).toBe(
      "Use drive_task_tree with latest:true to continue background, direct, and society nodes without replanning. (+1)",
    );
    expect(rows.find((line) => line.label === "operator")?.value).toBe(
      "/task-tree drive --route auto --wait-ms 1500 --max-steps 3 · /task-tree --json · /route last --json",
    );
  });

  it("does not render archived task-tree next actions once the tree is complete", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
          phase: "complete",
          driveComplete: true,
          nextActions: [
            "Inspect final artifacts before composing the final answer.",
          ],
        },
      },
    });

    expect(rows.map((line) => line.label)).not.toContain("next");
  });

  it("renders ready fixed-society parallel team routes", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
          parallelTeamRoutes: [{
            nodeId: "integrate",
            title: "Integrate workstreams",
            parallelTeams: [
              "roadmap/component workstream evidence synthesis",
              "memory workstream evidence synthesis",
              "runtime/framework/realtime workstream evidence synthesis",
            ],
          }],
        },
      },
    });

    expect(rows.map((line) => line.label)).toContain("teams");
    expect(rows.find((line) => line.label === "teams")?.value).toBe("integrate 3 teams");
  });

  it("renders executed fixed-society parallel teams separately from ready routes", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
          parallelTeamExecutions: [{
            nodeId: "integrate",
            title: "Integrate workstreams",
            parallelTeams: [
              "roadmap/component workstream evidence synthesis",
              "memory workstream evidence synthesis",
            ],
          }],
        },
      },
    });

    expect(rows.map((line) => line.label)).toContain("teams run");
    expect(rows.find((line) => line.label === "teams run")?.value).toBe("integrate 2 teams");
  });

  it("renders planning-context evidence when present", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
          planningContext: {
            planningIntent: "organism_entry",
            complexitySignalCount: 2,
            complexitySignals: ["multi-file", "memory"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 256,
            environmentCapabilities: ["organism control plane", "task-tree orchestration", "memory"],
            environmentConnectorApps: ["gmail", "slack"],
            workstreamContract: organismEntryWorkstreamContract(),
          },
        },
      },
    });

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "coverage",
      "scope",
      "planning",
      "operator",
      "continue",
    ]);
    expect(rows.find((line) => line.label === "scope")?.value).toBe(
      "workstream contract: implementation-before-review roadmap-workstream+benchmark-workstream roadmap/component+memory+runtime no benchmark modules",
    );
    expect(rows.find((line) => line.label === "planning")?.value).toBe(
      "intent organism_entry · signals 2 · snapshot 256 chars · capabilities organism control plane,task-tree orchestration,memory · connectors gmail,slack",
    );
    expect(rows.find((line) => line.label === "coverage")?.value).toBe(
      "control plane yes · society evidence no · connector apps gmail,slack",
    );
  });

  it("renders route-control workstream contract even without planning context", () => {
    const rows = workflowReceiptPanelLines(receipt({
      workstreamContract: organismEntryWorkstreamContract(),
    }));

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "scope",
      "operator",
      "continue",
    ]);
    expect(rows.find((line) => line.label === "scope")?.value).toBe(
      "workstream contract: implementation-before-review roadmap-workstream+benchmark-workstream roadmap/component+memory+runtime no benchmark modules",
    );
  });

  it("renders lane-mix evidence when present", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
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
      },
    });

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "work split",
      "coverage",
      "operator",
      "continue",
    ]);
    expect(rows.find((line) => line.label === "work split")?.value).toBe(
      "background 2 · society 1 · direct 1 · nodes 4 · full mix yes",
    );
    expect(rows.find((line) => line.label === "coverage")?.value).toBe(
      "lanes full · control plane no · society evidence no",
    );
  });

  it("renders full-stack organ coverage when present", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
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
            coveredNodeCount: 3,
            coveredOrgans: ["external research", "runtime organs", "capability map"],
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            fullStackOrganCoverage: true,
          },
        },
      },
    });

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "work split",
      "coverage",
      "components",
      "operator",
      "continue",
    ]);
    expect(rows.find((line) => line.label === "coverage")?.value).toBe(
      "lanes full · organs full · control plane yes · society evidence no",
    );
    expect(rows.find((line) => line.label === "components")?.value).toBe(
      "external research 1 · runtime organs 1 · capability map 1 · covered 3 · full-stack organs yes",
    );
  });

  it("renders connector app organ coverage in organism evidence when connector ids are absent", () => {
    const base = receipt();
    const rows = workflowReceiptPanelLines({
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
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
        },
      },
    });

    expect(rows.find((line) => line.label === "coverage")?.value).toBe(
      "lanes full · organs full · control plane yes · society evidence no · connector apps mapped 1",
    );
    expect(rows.find((line) => line.label === "components")?.value).toBe(
      "external research 1 · runtime organs 1 · capability map 1 · connector apps 1 · covered 4 · full-stack organs yes",
    );
  });

  it("renders merge-pending task-tree action", () => {
    const rows = workflowReceiptPanelLines(receipt({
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
          directStepCount: 1,
          mergePendingNodeIds: ["implement"],
          mergePendingTaskIds: ["bg-implement"],
          mergeRequestTool: "request_background_merge",
        },
      },
    }));

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "progress",
      "operator",
      "merge",
    ]);
    expect(rows.find((line) => line.label === "plan")?.value).toContain("1 direct");
    expect(rows.find((line) => line.label === "plan")?.value).toContain("1 merge pending");
    expect(rows.find((line) => line.label === "progress")?.value).toBe(
      "direct 1 · drive 2 · merge pending 1 · complete no",
    );
    expect(rows.find((line) => line.label === "operator")?.value).toBe(
      "/merge-task bg-implement · /task-tree --json · /route last --json",
    );
    expect(rows.find((line) => line.label === "merge")?.value).toBe("request_background_merge · bg-implement");
  });

  it("renders actual execution progress across direct, society, and elastic lanes", () => {
    const rows = workflowReceiptPanelLines(receipt({
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "drive_task_tree",
          phase: "complete",
          stopReason: "drive_complete",
          dispatchStartedCount: 3,
          driveStepCount: 4,
          directStepCount: 1,
          societyStepCount: 1,
          elasticStepCount: 1,
          driveComplete: true,
        },
      },
    }));

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "coverage",
      "readiness",
      "progress",
    ]);
    expect(rows.find((line) => line.label === "readiness")?.value).toBe(
      "/workflow elastic · missing single-receipt full lane mix evidence",
    );
    expect(rows.find((line) => line.label === "progress")?.value).toBe(
      "background 3 · direct 1 · society 1 · elastic 1 · drive 4 · complete yes",
    );
  });

  it("renders member tool evidence from elastic and fixed society workers", () => {
    const rows = workflowReceiptPanelLines(receipt({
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
            family: "elastic",
            toolName: "file_search",
            resultId: "elastic-u1-search",
            ok: true,
            unitId: "u1",
          },
          {
            family: "elastic",
            toolName: "file_search",
            resultId: "elastic-u2-search",
            ok: true,
            unitId: "u2",
          },
          {
            family: "society",
            toolName: "file_search",
            resultId: "society-m1-search",
            ok: false,
            memberId: "m1",
          },
        ],
      },
    }));

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "coverage",
      "readiness",
      "auto tools",
      "team tools",
    ]);
    expect(rows.find((line) => line.label === "coverage")?.value).toBe(
      "control plane no · society evidence yes",
    );
    expect(rows.find((line) => line.label === "readiness")?.value).toBe(
      "/workflow elastic · missing background distribution, direct coordinator, single-receipt full lane mix evidence",
    );
    expect(rows.find((line) => line.label === "auto tools")?.value).toBe(
      "file_search x2 ok",
    );
    expect(rows.find((line) => line.label === "team tools")?.value).toBe(
      "file_search x1 1 failed",
    );
  });

  it("renders route-readiness proof gaps before elastic-only member evidence", () => {
    const proofGapReceipt = receipt({
      taskTreeRoute: "elastic",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          elasticStepCount: 1,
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
        memberTools: [{
          family: "elastic",
          toolName: "file_search",
          resultId: "elastic-search",
          ok: true,
        }],
      },
    });
    const rows = workflowReceiptPanelLines(proofGapReceipt);

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "work split",
      "coverage",
      "readiness",
      "progress",
      "auto tools",
    ]);
    expect(rows.find((line) => line.label === "readiness")?.value).toBe(
      "/workflow society · missing fixed society, single-receipt full lane mix evidence",
    );
    const frame = plain(render(
      <WorkflowReceiptPanel theme={defaultTuiTheme} receipt={proofGapReceipt} />
    ).lastFrame() ?? "");
    expect(frame).toContain("/workflow society · missing fixed society");
  });

  it("renders request_background_merge execution evidence", () => {
    const rows = workflowReceiptPanelLines(receipt({
      routeMode: "direct",
      source: "operator",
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
          ok: true,
          taskId: "bg-1",
          artifactId: "artifact-bg-1",
        },
      },
    }));

    expect(rows.map((line) => line.label)).toEqual([
      "route",
      "routing",
      "plan",
      "merge",
    ]);
    expect(rows.find((line) => line.label === "merge")?.value).toBe("request_background_merge · bg-1 · ok");
  });
});
