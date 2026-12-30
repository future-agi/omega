import { describe, expect, it } from "vitest";
import { workflowReceiptHudChip, workflowReceiptSettledLine, workflowReceiptIsNotable } from "./workflow-receipt-chip.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

const BANNED_DISPLAY_WORDS = /\b(society|organism|organs?|lanes?|task-tree|elastic|preflight|classifier|signals?|receipt)\b/i;

function receipt(overrides: Partial<ChatWorkflowTurnReceipt> = {}): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "auto",
    source: "auto",
    classifier: {
      route: "direct",
      reason: "simple turn",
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
    },
    ...overrides,
  };
}

describe("workflow receipt HUD chip", () => {
  it("labels direct settlements from auto routing as done", () => {
    expect(workflowReceiptHudChip(receipt())).toEqual({
      label: "done",
      tone: "muted",
    });
  });

  // The "how this ran" panel should only appear when the turn actually did something. A plain "hello"
  // → a one-line reply must NOT surface a route/routing/plan breakdown, even under /verbose.
  describe("workflowReceiptIsNotable — gates the run panel", () => {
    it("a plain direct turn (nothing ran) is NOT notable → the panel is suppressed", () => {
      expect(workflowReceiptIsNotable(receipt())).toBe(false);
    });
    it("a turn that called the task tree IS notable", () => {
      expect(workflowReceiptIsNotable(receipt({
        routeMode: "organism",
        execution: { modelTurn: true, suggestedTool: "run_task_tree", taskTree: { expected: true, toolCalled: true } },
      }))).toBe(true);
    });
    it("an agent-team turn IS notable", () => {
      expect(workflowReceiptIsNotable(receipt({
        execution: {
          modelTurn: true,
          taskTree: { expected: false, toolCalled: false },
          society: { expected: true, engaged: true, route: "fixed", nodeCount: 1, totalAgents: 3, totalTools: 0, finalTextChars: 42 },
        },
      }))).toBe(true);
    });
    it("a turn needing the operator (warn state) IS notable", () => {
      expect(workflowReceiptIsNotable(receipt({
        routeMode: "organism",
        execution: { modelTurn: true, suggestedTool: "run_task_tree", taskTree: { expected: true, toolCalled: false } },
      }))).toBe(true);
    });
  });

  it("labels planned-task settlements in plain words (no tool ids)", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "complex turn",
        signalCount: 2,
        signals: ["multi-file", "tests"],
        suggestedTool: "run_task_tree",
      },
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
        },
      },
    }))).toEqual({
      label: "done · planned tasks",
      tone: "highlight",
    });
  });

  it("labels a suggested-but-never-run plan honestly", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: false,
        },
      },
    }))).toEqual({
      label: "plan not run yet",
      tone: "warn",
    });
  });

  it("labels full lane-mix receipts with the plain step count", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      taskTreeRoute: "elastic",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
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
    }))).toEqual({
      label: "done · 4 steps",
      tone: "highlight",
    });
  });

  it("promotes parked next actions as ONE in-progress command", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      taskTreeRoute: "elastic",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "dispatch_task_tree",
          phase: "tree",
          dispatchStartedCount: 1,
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
          nextActions: [
            "Use drive_task_tree with this dispatch receipt, or latest:true in a later turn, to continue unblocked background and society/elastic nodes without re-planning.",
          ],
        },
      },
    }))).toEqual({
      label: "in progress · /task-tree drive --route elastic",
      tone: "warn",
    });
  });

  it("promotes merge-pending work as ONE needs-action command", () => {
    const pending = receipt({
      routeMode: "organism",
      taskTreeRoute: "elastic",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "drive_task_tree",
          phase: "drive",
          stopReason: "drive_merge_pending",
          mergePendingNodeIds: ["implement"],
          mergePendingTaskIds: ["bg-implement"],
          mergeRequestTool: "request_background_merge",
        },
      },
    });
    expect(workflowReceiptHudChip(pending)).toEqual({
      label: "needs action · /merge-task bg-implement",
      tone: "warn",
    });
    expect(workflowReceiptSettledLine(pending)?.label).toBe("background changes are ready · /merge-task bg-implement brings them in");
  });

  it("keeps plain done labels for completed plans with archived next actions", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      taskTreeRoute: "elastic",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          phase: "complete",
          driveComplete: true,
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
          nextActions: [
            "Inspect final artifacts before composing the final answer.",
          ],
        },
      },
    }))).toEqual({
      label: "done · 4 steps",
      tone: "highlight",
    });
  });

  it("counts parallel teams in plain words", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      taskTreeRoute: "elastic",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          parallelTeamExecutions: [{
            nodeId: "integrate",
            title: "Integrate workstreams",
            parallelTeams: [
              "roadmap/component workstream evidence synthesis",
              "memory workstream evidence synthesis",
            ],
          }],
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
    }))).toEqual({
      label: "done · 2 teams",
      tone: "highlight",
    });
  });

  it("collapses organ-coverage detail to a plain planned-tasks label", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      taskTreeRoute: "elastic",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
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
            coveredNodeCount: 2,
            coveredOrgans: ["external research", "runtime organs"],
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 0,
            fullStackOrganCoverage: true,
          },
        },
      },
    }))).toEqual({
      label: "done · planned tasks",
      tone: "highlight",
    });
  });

  it("labels failed setup checks with the one diagnosing command instead of audit prose", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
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
    }))).toEqual({
      label: "needs setup · run /doctor",
      tone: "warn",
    });
  });

  it("surfaces partial route readiness as ONE in-progress command", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
        },
        memberTools: [{
          family: "elastic",
          toolName: "file_search",
          resultId: "elastic-search",
          ok: true,
        }],
      },
    }))).toEqual({
      label: "in progress · /workflow elastic",
      tone: "warn",
    });
  });

  it("counts settled agent tool runs and failures in plain words", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "organism",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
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
            toolName: "file_search",
            resultId: "elastic-u1-search",
            ok: true,
            unitId: "u1",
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
    }))).toEqual({
      label: "done · 2 agent tool runs · 1 failed",
      tone: "warn",
    });
  });

  it("labels team settlements with the agent count", () => {
    expect(workflowReceiptHudChip(receipt({
      routeMode: "elastic",
      source: "operator",
      execution: {
        modelTurn: true,
        taskTree: {
          expected: false,
          toolCalled: false,
        },
        society: {
          expected: true,
          engaged: true,
          route: "elastic",
          nodeCount: 4,
          totalAgents: 5,
          totalTools: 3,
          finalTextChars: 1200,
        },
      },
    }))).toEqual({
      label: "done · 5-agent team",
      tone: "highlight",
    });
  });
});

describe("workflow receipt settled line (the one optional line under a reply)", () => {
  it("returns nothing for an ordinary direct turn", () => {
    expect(workflowReceiptSettledLine(receipt())).toBeUndefined();
  });

  it("announces a finished agent team with one follow-up command", () => {
    expect(workflowReceiptSettledLine(receipt({
      routeMode: "elastic",
      source: "operator",
      execution: {
        modelTurn: true,
        taskTree: { expected: false, toolCalled: false },
        society: {
          expected: true,
          engaged: true,
          route: "elastic",
          nodeCount: 3,
          totalAgents: 3,
          totalTools: 2,
          finalTextChars: 900,
        },
      },
    }))).toEqual({
      label: "✓ 3 agents finished · /verbose for details",
      tone: "muted",
    });
  });

  it("announces finished planned tasks", () => {
    expect(workflowReceiptSettledLine(receipt({
      routeMode: "organism",
      source: "classifier",
      execution: {
        modelTurn: true,
        taskTree: { expected: true, toolCalled: true, phase: "complete", driveComplete: true },
      },
    }))).toEqual({
      label: "✓ planned tasks finished · /verbose for details",
      tone: "muted",
    });
  });

  it("does not call a message failed whose agents did not finish their plan", () => {
    // Omega had made the game itself and played it, and "failed" stood under its answer.
    const line = workflowReceiptSettledLine(receipt({
      routeMode: "organism",
      source: "classifier",
      execution: { modelTurn: true, taskTree: { expected: true, toolCalled: true, ok: false } },
    }));
    expect(line).toEqual({
      label: "the agents did not finish their own plan",
      tone: "warn",
    });
  });

  it("keeps warn states visible", () => {
    const line = workflowReceiptSettledLine(receipt({
      routeMode: "organism",
      source: "classifier",
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        taskTree: { expected: true, toolCalled: false },
      },
    }));
    expect(line?.tone).toBe("warn");
    expect(line?.label).toContain("plan not run yet");
  });

  it("never leaks internal vocabulary into chip or settled-line labels", () => {
    const receipts = [
      receipt(),
      receipt({
        routeMode: "organism",
        source: "classifier",
        execution: {
          modelTurn: true,
          suggestedTool: "run_task_tree",
          taskTree: { expected: true, toolCalled: true },
        },
      }),
      receipt({
        routeMode: "elastic",
        source: "operator",
        execution: {
          modelTurn: true,
          taskTree: { expected: false, toolCalled: false },
          society: {
            expected: true,
            engaged: true,
            route: "elastic",
            nodeCount: 4,
            totalAgents: 5,
            totalTools: 3,
            finalTextChars: 1200,
          },
        },
      }),
    ];
    for (const r of receipts) {
      expect(workflowReceiptHudChip(r).label).not.toMatch(BANNED_DISPLAY_WORDS);
      const line = workflowReceiptSettledLine(r);
      if (line !== undefined) {
        expect(line.label).not.toMatch(BANNED_DISPLAY_WORDS);
      }
    }
  });
});

describe("a team whose members failed", () => {
  const team = (failedAgents: number | undefined, memberToolsOk = true): ChatWorkflowTurnReceipt => receipt({
    routeMode: "auto",
    source: "auto",
    execution: {
      modelTurn: true,
      taskTree: { expected: false, toolCalled: false },
      society: {
        expected: true,
        engaged: true,
        route: "fixed",
        nodeCount: 2,
        totalAgents: 2,
        totalTools: 4,
        finalTextChars: 0,
        ...(failedAgents !== undefined ? { failedAgents } : {}),
      },
      memberTools: [
        { family: "society", toolName: "file_read", resultId: "r1", ok: memberToolsOk, memberId: "a1" },
        { family: "society", toolName: "file_read", resultId: "r2", ok: true, memberId: "a2" },
      ],
    },
  });

  it("never reads as finished when every member failed, even though their tool runs succeeded", () => {
    expect(workflowReceiptHudChip(team(2))).toEqual({ label: "done · 2 of 2 agents failed", tone: "warn" });
    const line = workflowReceiptSettledLine(team(2));
    expect(line?.tone).toBe("warn");
    expect(line?.label).not.toContain("✓");
    expect(line?.label).not.toContain("finished");
    expect(line?.label).toContain("2 of 2 agents failed");
  });

  it("reports a partial failure the same way", () => {
    expect(workflowReceiptSettledLine(team(1))).toEqual({ label: "done · 1 of 2 agents failed", tone: "warn" });
  });

  it("control: a team with no failed member still reads as finished", () => {
    expect(workflowReceiptSettledLine(team(undefined))).toEqual({ label: "✓ 2 agents finished · /verbose for details", tone: "muted" });
  });

  it("points at a report that lists the team, never at /agents", () => {
    for (const r of [team(undefined), team(1), team(undefined, false)]) {
      expect(workflowReceiptSettledLine(r)?.label).not.toContain("/agents");
    }
  });
});
