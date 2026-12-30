import type { JsonObject, ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import { decideOrganismWorkflowChoice } from "./organism-workflow-choice.js";
import {
  buildChatWorkflowSocietyTurnReceipt,
  buildChatWorkflowTurnReceipt,
} from "./workflow-turn-receipt.js";
import { taskTreeBackgroundContinuationPrompt } from "./task-tree-continuation-hint.js";
import { chatWorkflowTaskTreeContinuationControlMessage } from "./workflow-task-tree-continuation-control.js";
import { chatWorkflowTurnRouteControlMessage } from "./workflow-turn-route.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { SocietyTree } from "../society/contract.js";
import { insteadOfAPlan, judgePlans } from "./many-agents-wish.js";
import { workflowReceiptSettledLine } from "./tui/workflow-receipt-chip.js";
import type {
  SocietyCandidateReconciliationReceipt,
  SocietyCandidateResolutionReceipt,
} from "../society/candidate-reconciliation.js";

function result(input: {
  readonly id: string;
  readonly name: string;
  readonly ok?: boolean;
  readonly content?: ToolResult["content"];
}): ToolResult {
  return {
    id: input.id,
    name: input.name,
    ok: input.ok ?? true,
    content: input.content ?? {},
  };
}

const ORGANISM_ENVIRONMENT_SNAPSHOT = [
  "Available Omega capability stack for this organism turn:",
  "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
  "- society/direct synthesis: elastic fork-join for ready nodes.",
  "- memory: recall and write durable context.",
  "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: gmail (gmail_search); slack (slack_post_message).",
].join("\n");

const CANDIDATE_RECONCILIATION = {
  protocol: "omega-society-candidate-reconciliation/v1",
  workerCandidates: [
    {
      unitId: "primary",
      answer: "42",
      normalized: "42",
      concrete: true,
    },
  ],
  concreteCandidates: ["42"],
  conflictingConcreteCandidates: false,
  synthesizedCandidate: "42",
  synthesizedDiffersFromWorkers: false,
  required: false,
} as const satisfies SocietyCandidateReconciliationReceipt;

const CANDIDATE_RESOLUTION = {
  protocol: "omega-society-candidate-resolution/v1",
  status: "supported",
  selectedCandidate: "42",
  normalizedSelectedCandidate: "42",
  contract: {
    sourceRepresentation: true,
    completePeriodPanel: true,
    collectionCardinality: true,
    coherentRatioGranularity: true,
  },
  support: {
    kind: "deterministic-computation",
    resultIds: ["shell-result-1"],
    artifactDigests: ["sha256:fixture"],
    supersedesResultIds: ["draft-result-1"],
    operation: "sum the recorded values",
    output: "42",
    sourceBasis: "opened source payload",
    sourceVintage: "2026-08-01",
    comparisonVintage: "2026-08-02",
    predicate: "include every requested collection member exactly once",
    requestedMemberCount: 2,
    coveredMemberCount: 2,
    matchedExamples: ["member-a"],
    excludedExamples: ["out-of-scope-member"],
    independentCrossCheck: true,
    vintageResolution: "comparison-no-change",
  },
} as const satisfies SocietyCandidateResolutionReceipt;

describe("workflow turn receipt", () => {
  it("retains a text-only truncation even with no tool receipts", () => {
    const outputTruncation = { reason: "output_limit" as const, providerStopReason: "MAX_TOKENS" };
    const receipt = buildChatWorkflowTurnReceipt({
      choice: decideOrganismWorkflowChoice({ text: "hi" }),
      route: { routeMode: "auto", source: "auto" },
      run: { toolResults: [], outputTruncation }
    });
    expect(receipt.outputTruncation).toEqual(outputTruncation);
  });
  it("counts a plan that was handed back as no plan, so no line says that agents did not finish it", () => {
    const messages = [{ role: "user" as const, content: "use 200 agents" }];
    judgePlans(messages, [{ id: "p", name: "run_task_tree", arguments: { task: "Create it" } }]);
    const back = result({ id: "p", name: "run_task_tree", content: insteadOfAPlan("p")! });
    const receiptOf = (toolResults: ToolResult[]) =>
      buildChatWorkflowTurnReceipt({
        choice: decideOrganismWorkflowChoice({ text: "hi" }),
        route: { routeMode: "auto", source: "auto" },
        run: { toolResults },
      });
    expect(receiptOf([back]).execution.taskTree).toEqual({ expected: false, toolCalled: false });
    expect(workflowReceiptSettledLine(receiptOf([back]))).toBeUndefined();
    const failed = result({ id: "q", name: "run_task_tree", content: { ok: false } });
    expect(workflowReceiptSettledLine(receiptOf([back, failed]))?.label).toContain("did not finish their own plan");
  });
  it("records direct route decisions without inventing task-tree execution", () => {
    const choice = decideOrganismWorkflowChoice({ text: "hi" });

    expect(buildChatWorkflowTurnReceipt({
      choice,
      route: { routeMode: "auto", source: "auto" },
      run: { toolResults: [] },
    })).toMatchObject({
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "auto",
      source: "auto",
      classifier: {
        route: "direct",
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
    });
  });

  it("preserves protocol-tagged candidate reconciliation and resolution on direct receipts", () => {
    const choice = decideOrganismWorkflowChoice({ text: "resolve the recorded candidates" });
    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route: { routeMode: "direct", source: "operator" },
      run: { toolResults: [] },
      candidateReconciliation: CANDIDATE_RECONCILIATION,
      candidateResolution: CANDIDATE_RESOLUTION,
    });

    expect(receipt.execution.candidateReconciliation).toBe(CANDIDATE_RECONCILIATION);
    expect(receipt.execution.candidateResolution).toBe(CANDIDATE_RESOLUTION);
  });

  it("records organism task-tree route control and run_task_tree settlement", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Wire memory, tools, society, and tests across reusable components.",
    });
    const route = { routeMode: "organism", source: "classifier" } as const;
    const routeControl = chatWorkflowTurnRouteControlMessage(route, choice);

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route,
      ...(routeControl !== undefined ? { routeControl } : {}),
      run: {
        toolResults: [
          result({
            id: "organism-status",
            name: "organism_status",
            content: {
              ok: true,
              organism: {
                fullCapabilityVisible: true,
                taskTreeCoreReady: true,
                statusOrgansReady: true,
                threeLaneToolsReady: true,
                missingStatusOrgans: [],
                missingCoreTools: [],
              },
              nextActions: [
                "Use organism_status for integration posture, then ground completion claims in workflow_status and task-tree receipts.",
              ],
            },
          }),
          result({
            id: "task-tree-run",
            name: "run_task_tree",
            content: {
              ok: true,
              phase: "drive",
              stopReason: "drive_background_started",
              dispatch: {
                startedCount: 0,
                nodes: [
                  { id: "inspect", lane: "researcher" },
                  { id: "implement", lane: "coder" },
                  { id: "coordinate", lane: "direct" },
                  { id: "integrate", lane: "society" },
                ],
                planningContext: {
                  planningIntent: "organism_entry",
                  complexitySignals: ["memory, tool, MCP, platform, or society integration"],
                  environmentSnapshot: ORGANISM_ENVIRONMENT_SNAPSHOT,
                  workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
                },
              },
              drive: {
                stepCount: 1,
                finalStatus: {
                  complete: false,
                  executionCapabilities: {
                    taskTreeCoreReady: true,
                    threeLaneToolsReady: false,
                    advanceToolReady: true,
                    coreTools: ["drive_task_tree", "inspect_task_tree"],
                    missingCoreTools: [],
                    routes: {
                      background: { available: true, tools: ["advance_task_tree", "drive_task_tree"] },
                      direct: { available: true, tools: ["run_task_tree_direct"] },
                      elastic: { available: false, tools: [] },
                      society: { available: false },
                    },
                  },
                },
              },
              continuationHint: {
                event: "task-tree:background:done",
                scheduleTask: {
                  input: {
                    when: "on-event task-tree:background:done",
                    prompt: "Continue the latest Omega task tree.",
                  },
                  approvalRequired: true,
                },
                driveTaskTree: {
                  input: {
                    latest: true,
                    waitMs: 1500,
                    maxSteps: 3,
                    route: "auto",
                  },
                },
              },
            },
          }),
        ],
      },
    });

    expect(receipt).toMatchObject({
      routeMode: "organism",
      source: "classifier",
      taskTreeRoute: "auto",
      routeControl: true,
      workstreamContract: {
        implementation: {
          concreteLaneBeforeReview: true,
          reviewBeforeFinalSynthesis: true,
        },
        parallelRoadmapRun: {
          roadmapNodeId: "roadmap-workstream",
          runStatusNodeId: "benchmark-workstream",
        },
        distributedSubagentWorktree: {
          workstreamFamilies: ["roadmap/component", "memory", "runtime"],
        },
      },
      execution: {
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
            "Use organism_status for integration posture, then ground completion claims in workflow_status and task-tree receipts.",
          ],
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          resultId: "task-tree-run",
          ok: true,
          phase: "drive",
          stopReason: "drive_background_started",
          dispatchStartedCount: 0,
          driveStepCount: 1,
          driveComplete: false,
          executionCapabilities: {
            taskTreeCoreReady: true,
            threeLaneToolsReady: false,
            advanceToolReady: true,
            coreTools: ["drive_task_tree", "inspect_task_tree"],
            missingCoreTools: [],
            routes: {
              background: { available: true, tools: ["advance_task_tree", "drive_task_tree"] },
              direct: { available: true, tools: ["run_task_tree_direct"] },
              elastic: { available: false, tools: [] },
              society: { available: false },
            },
          },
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
          planningContext: {
            planningIntent: "organism_entry",
            complexitySignalCount: 1,
            complexitySignals: ["memory, tool, MCP, platform, or society integration"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: ORGANISM_ENVIRONMENT_SNAPSHOT.length,
            environmentCapabilities: ["task-tree orchestration", "society/direct synthesis", "memory", "connector app tools"],
            environmentConnectorApps: ["gmail", "slack"],
            workstreamContract: {
              protocol: "omega-chat-organism-workstream-contract/v0",
              parallelRoadmapRun: {
                roadmapNodeId: "roadmap-workstream",
                runStatusNodeId: "benchmark-workstream",
              },
            },
          },
          continuation: {
            event: "task-tree:background:done",
            scheduleWhen: "on-event task-tree:background:done",
            prompt: "Continue the latest Omega task tree.",
            approvalRequired: true,
            driveLatest: true,
            driveRoute: "auto",
            driveWaitMs: 1500,
            driveMaxSteps: 3,
          },
        },
      },
    });
    expect(receipt.classifier.signals).toEqual(expect.arrayContaining([
      "multi-file or cross-component implementation",
      "memory, tool, MCP, platform, or society integration",
    ]));
  });

  it("keeps external research, framework, and realtime capabilities in planning context receipts", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Wire all components autonomously with web research, forge tools, realtime, and safety.",
    });
    const route = { routeMode: "organism", source: "classifier" } as const;
    const routeControl = chatWorkflowTurnRouteControlMessage(route, choice);
    const environmentSnapshot = [
      "Available Omega capability stack for this organism turn:",
      "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
      "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
      "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      "- scheduling and safety: resume parked task trees. Tools: schedule_task.",
    ].join("\n");

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route,
      ...(routeControl !== undefined ? { routeControl } : {}),
      run: {
        toolResults: [
          result({
            id: "task-tree-run",
            name: "run_task_tree",
            content: {
              ok: true,
              phase: "dispatch",
              dispatch: {
                startedCount: 1,
                nodes: [{ id: "inspect", lane: "researcher" }],
                planningContext: {
                  planningIntent: "organism_entry",
                  complexitySignals: ["frontier autonomous chat-system work"],
                  environmentSnapshot,
                },
              },
            },
          }),
        ],
      },
    });

    expect(receipt.execution.taskTree.planningContext).toMatchObject({
      planningIntent: "organism_entry",
      environmentCapabilities: [
        "external research",
        "framework/tool-forge organs",
        "realtime/session continuity",
        "scheduling and safety",
      ],
    });
  });

  it("records direct dispatch_task_tree tool calls as settled task-tree execution", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Create a full Omega organism plan with background, direct, and society workstreams.",
    });
    const route = { routeMode: "organism", source: "classifier" } as const;

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route,
      run: {
        toolResults: [
          result({
            id: "dispatch-1",
            name: "dispatch_task_tree",
            content: {
              ok: true,
              protocol: "omega-chat-task-dispatch/v0",
              mode: "tree",
              task: "Create a full Omega organism plan with background, direct, and society workstreams.",
              executes: true,
              startedCount: 1,
              planningContext: {
                planningIntent: "organism_entry",
                complexitySignals: ["parallel/backgroundable subtasks", "society integration"],
                environmentSnapshot: ORGANISM_ENVIRONMENT_SNAPSHOT,
              },
              nodes: [
                { id: "research", title: "Research current context", lane: "researcher" },
                { id: "coordinate", title: "Coordinate direct synthesis", lane: "direct" },
                { id: "integrate", title: "Integrate with elastic society", lane: "society" },
              ],
              laneMix: {
                nodeCount: 3,
                lanes: ["researcher", "direct", "society"],
                researcherLaneCount: 1,
                coderLaneCount: 0,
                societyLaneCount: 1,
                directLaneCount: 1,
                backgroundLaneCount: 1,
                fullOrganismLaneMix: true,
              },
              executionCapabilities: {
                taskTreeCoreReady: true,
                threeLaneToolsReady: true,
                advanceToolReady: true,
                coreTools: ["run_task_tree", "drive_task_tree", "inspect_task_tree"],
                missingCoreTools: [],
                distributionTools: ["start_background_task", "run_task_tree_direct", "run_task_tree_elastic"],
                routes: {
                  background: { available: true, tools: ["start_background_task"] },
                  direct: { available: true, tools: ["run_task_tree_direct"] },
                  elastic: { available: true, tools: ["run_task_tree_elastic"] },
                  society: { available: false, tools: [] },
                },
              },
              nextActions: [
                "Use inspect_task_tree to read done/running/ready/waiting/blocked node state before claiming progress.",
                "Use drive_task_tree with this dispatch receipt, or latest:true in a later turn, to continue unblocked background and society/elastic nodes without re-planning.",
              ],
            },
          }),
        ],
      },
    });

    expect(receipt).toMatchObject({
      routeMode: "organism",
      routeControl: false,
      execution: {
        taskTree: {
          expected: false,
          toolCalled: true,
          toolName: "dispatch_task_tree",
          resultId: "dispatch-1",
          ok: true,
          phase: "tree",
          dispatchStartedCount: 1,
          laneMix: {
            nodeCount: 3,
            backgroundLaneCount: 1,
            societyLaneCount: 1,
            directLaneCount: 1,
            fullOrganismLaneMix: true,
          },
          executionCapabilities: {
            taskTreeCoreReady: true,
            threeLaneToolsReady: true,
            advanceToolReady: true,
            routes: {
              background: { available: true, tools: ["start_background_task"] },
              direct: { available: true, tools: ["run_task_tree_direct"] },
              elastic: { available: true, tools: ["run_task_tree_elastic"] },
              society: { available: false, tools: [] },
            },
          },
          planningContext: {
            planningIntent: "organism_entry",
            complexitySignalCount: 2,
            complexitySignals: ["parallel/backgroundable subtasks", "society integration"],
            environmentSnapshotPresent: true,
            environmentCapabilities: ["task-tree orchestration", "society/direct synthesis", "memory", "connector app tools"],
            environmentConnectorApps: ["gmail", "slack"],
          },
          nextActions: [
            "Use inspect_task_tree to read done/running/ready/waiting/blocked node state before claiming progress.",
            "Use drive_task_tree with this dispatch receipt, or latest:true in a later turn, to continue unblocked background and society/elastic nodes without re-planning.",
          ],
        },
      },
    });
  });

  it("records inspect_task_tree ready fixed-society parallel team routes", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Continue the organism workstream and use fixed society teams.",
    });

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route: { routeMode: "organism", source: "classifier" },
      run: {
        toolResults: [
          result({
            id: "inspect-tree",
            name: "inspect_task_tree",
            content: {
              ok: true,
              mode: "status",
              complete: false,
              readySocietyParallelTeamRoutes: [{
                nodeId: "integrate",
                title: "Integrate workstreams",
                parallelTeams: [
                  "roadmap/component workstream evidence synthesis",
                  "memory workstream evidence synthesis",
                  "runtime/framework/realtime workstream evidence synthesis",
                ],
              }],
              executionCapabilities: {
                taskTreeCoreReady: true,
                threeLaneToolsReady: true,
                advanceToolReady: true,
                routes: {
                  background: { available: true },
                  direct: { available: true },
                  elastic: { available: true },
                  society: { available: true },
                },
              },
            },
          }),
        ],
      },
    });

    expect(receipt.execution.taskTree).toMatchObject({
      toolCalled: true,
      toolName: "inspect_task_tree",
      resultId: "inspect-tree",
      phase: "status",
      parallelTeamRoutes: [{
        nodeId: "integrate",
        title: "Integrate workstreams",
        parallelTeams: [
          "roadmap/component workstream evidence synthesis",
          "memory workstream evidence synthesis",
          "runtime/framework/realtime workstream evidence synthesis",
        ],
      }],
      executionCapabilities: {
        taskTreeCoreReady: true,
        threeLaneToolsReady: true,
        advanceToolReady: true,
      },
    });
  });

  it("records direct drive_task_tree initial-status fixed-team routes", () => {
    const choice = decideOrganismWorkflowChoice({
      text: taskTreeBackgroundContinuationPrompt(),
    });
    const routeControl = chatWorkflowTaskTreeContinuationControlMessage({
      route: "auto",
      waitMs: 1500,
      maxSteps: 3,
    });

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route: { routeMode: "organism", source: "classifier" },
      routeControl,
      run: {
        toolResults: [
          result({
            id: "drive-tree",
            name: "drive_task_tree",
            content: {
              ok: true,
              mode: "drive",
              stopReason: "idle",
              stepCount: 0,
              initialStatus: {
                complete: false,
                readySocietyParallelTeamRoutes: [{
                  nodeId: "integrate",
                  title: "Integrate workstreams",
                  parallelTeams: [
                    "roadmap/component workstream evidence synthesis",
                    "memory workstream evidence synthesis",
                  ],
                }],
              },
              finalStatus: {
                complete: false,
              },
            },
          }),
        ],
      },
    });

    expect(receipt.execution.taskTree).toMatchObject({
      expected: true,
      toolCalled: true,
      toolName: "drive_task_tree",
      resultId: "drive-tree",
      driveStepCount: 0,
      parallelTeamRoutes: [{
        nodeId: "integrate",
        title: "Integrate workstreams",
        parallelTeams: [
          "roadmap/component workstream evidence synthesis",
          "memory workstream evidence synthesis",
        ],
      }],
    });
  });

  it("records advance_task_tree fixed-society parallel-team execution", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Advance the organism workstream through fixed society teams.",
    });

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route: { routeMode: "organism", source: "classifier" },
      run: {
        toolResults: [
          result({
            id: "advance-tree",
            name: "advance_task_tree",
            content: {
              ok: true,
              mode: "advance",
              phase: "society",
              route: "auto",
              task: "Advance the organism workstream through fixed society teams.",
              executes: true,
              result: {
                ok: true,
                protocol: "omega-chat-task-society/v0",
                mode: "society",
                executes: true,
                parallelTeams: [
                  "roadmap/component workstream evidence synthesis",
                  "memory workstream evidence synthesis",
                ],
                node: {
                  id: "integrate",
                  title: "Integrate workstreams",
                  lane: "society",
                },
              },
            },
          }),
        ],
      },
    });

    expect(receipt.execution.taskTree).toMatchObject({
      toolCalled: true,
      toolName: "advance_task_tree",
      resultId: "advance-tree",
      ok: true,
      phase: "society",
      societyStepCount: 1,
      parallelTeamExecutions: [{
        nodeId: "integrate",
        title: "Integrate workstreams",
        parallelTeams: [
          "roadmap/component workstream evidence synthesis",
          "memory workstream evidence synthesis",
        ],
      }],
    });
  });

  it("records task-tree organ coverage from full-stack plan nodes", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Wire all components autonomously with web research, forge tools, realtime, and safety.",
    });
    const route = { routeMode: "organism", source: "classifier" } as const;
    const routeControl = chatWorkflowTurnRouteControlMessage(route, choice);

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route,
      ...(routeControl !== undefined ? { routeControl } : {}),
      run: {
        toolResults: [
          result({
            id: "task-tree-run",
            name: "run_task_tree",
            content: {
              ok: true,
              phase: "dispatch",
              dispatch: {
                startedCount: 2,
                nodes: [
                  { id: "inspect", title: "Inspect local context", lane: "researcher" },
                  { id: "external-research", title: "Check external research context", lane: "researcher" },
                  { id: "capabilities", role: "memory_steward", title: "Map capability stack", lane: "society" },
                  { id: "runtime-organs", title: "Map runtime organs", objective: "Map framework/tool-forge and realtime/session-continuity organs.", lane: "society" },
                  { id: "coordinate", title: "Coordinate organism decision", lane: "direct" },
                ],
              },
            },
          }),
        ],
      },
    });

    expect(receipt.execution.taskTree.organCoverage).toEqual({
      coveredNodeCount: 3,
      coveredOrgans: ["external research", "runtime organs", "capability map"],
      externalResearchNodeCount: 1,
      runtimeOrganNodeCount: 1,
      capabilityMapNodeCount: 1,
      fullStackOrganCoverage: true,
    });
  });

  it("records drive_task_tree continuation turns as task-tree execution", () => {
    const prompt = taskTreeBackgroundContinuationPrompt();
    const choice = decideOrganismWorkflowChoice({
      text: prompt,
    });
    const routeControl = chatWorkflowTaskTreeContinuationControlMessage({
      route: "auto",
      waitMs: 1500,
      maxSteps: 3,
    });

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route: { routeMode: "organism", source: "classifier" },
      routeControl,
      run: {
        toolResults: [
          result({
            id: "task-tree-drive",
            name: "drive_task_tree",
            content: {
              ok: true,
              mode: "drive",
              stopReason: "background_started",
              stepCount: 2,
              steps: [
                { phase: "elastic" },
                { phase: "background" },
              ],
              complete: false,
              planningContext: {
                planningIntent: "organism_entry",
                complexitySignals: ["frontier autonomous chat-system work"],
                environmentSnapshot: ORGANISM_ENVIRONMENT_SNAPSHOT,
              },
              finalStatus: {
                complete: false,
                preflightAudit: {
                  clean: false,
                  fullCapabilityVisible: "no",
                  taskTreeCoreReady: "yes",
                  statusOrgansReady: "no",
                  threeLaneToolsReady: "unknown",
                  missingStatusOrgans: ["framework_status"],
                  missingCoreTools: [],
                  details: [
                    "full capability visible: no",
                    "status organs ready: no; missing: framework_status",
                    "three-lane tools ready: unknown",
                  ],
                },
                nodes: [
                  { id: "inspect", lane: "researcher" },
                  { id: "coordinate", lane: "direct" },
                  { id: "integrate", lane: "society" },
                ],
              },
              continuationHint: {
                event: "task-tree:background:done",
                scheduleTask: {
                  input: {
                    when: "on-event task-tree:background:done",
                    prompt: "Continue the latest Omega task tree.",
                  },
                  approvalRequired: true,
                },
                driveTaskTree: {
                  input: {
                    latest: true,
                    waitMs: 1500,
                    maxSteps: 3,
                    route: "auto",
                  },
                },
              },
            },
          }),
        ],
      },
    });

    expect(receipt).toMatchObject({
      routeControl: true,
      execution: {
        suggestedTool: "drive_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "drive_task_tree",
          resultId: "task-tree-drive",
          ok: true,
          phase: "drive",
          stopReason: "background_started",
          driveStepCount: 2,
          elasticStepCount: 1,
          driveComplete: false,
          laneMix: {
            nodeCount: 3,
            lanes: ["researcher", "direct", "society"],
            researcherLaneCount: 1,
            coderLaneCount: 0,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 1,
            fullOrganismLaneMix: true,
          },
          preflightAudit: {
            clean: false,
            fullCapabilityVisible: "no",
            taskTreeCoreReady: "yes",
            statusOrgansReady: "no",
            threeLaneToolsReady: "unknown",
            missingStatusOrgans: ["framework_status"],
          },
          planningContext: {
            planningIntent: "organism_entry",
            complexitySignalCount: 1,
            complexitySignals: ["frontier autonomous chat-system work"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: ORGANISM_ENVIRONMENT_SNAPSHOT.length,
            environmentCapabilities: ["task-tree orchestration", "society/direct synthesis", "memory", "connector app tools"],
            environmentConnectorApps: ["gmail", "slack"],
          },
          continuation: {
            event: "task-tree:background:done",
            scheduleWhen: "on-event task-tree:background:done",
            approvalRequired: true,
            driveLatest: true,
            driveRoute: "auto",
            driveWaitMs: 1500,
            driveMaxSteps: 3,
          },
        },
      },
    });
  });

  it("records nested run_task_tree direct, society, and elastic drive steps", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Integrate memory, runtime, and society evidence.",
    });
    const route = { routeMode: "organism", source: "classifier" } as const;
    const routeControl = chatWorkflowTurnRouteControlMessage(route, choice);

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route,
      ...(routeControl !== undefined ? { routeControl } : {}),
      run: {
        toolResults: [
          result({
            id: "task-tree-run",
            name: "run_task_tree",
            content: {
              ok: true,
              phase: "drive",
              dispatch: {
                nodes: [
                  { id: "inspect", lane: "researcher" },
                  { id: "coordinate", lane: "direct" },
                  { id: "integrate", lane: "society" },
                  { id: "critique", lane: "society" },
                ],
              },
              drive: {
                stepCount: 4,
                finalStatus: { complete: false },
                steps: [
                  { phase: "direct", result: { result: { node: { id: "coordinate", lane: "direct" } } } },
                  {
                    phase: "society",
                    result: {
                      result: {
                        protocol: "omega-chat-task-society/v0",
                        mode: "society",
                        executes: true,
                        parallelTeams: [
                          "roadmap/component workstream evidence synthesis",
                          "memory workstream evidence synthesis",
                        ],
                        node: { id: "integrate", title: "Integrate workstreams", lane: "society" },
                      },
                    },
                  },
                  { phase: "elastic", result: { result: { node: { id: "critique", lane: "society" } } } },
                  { phase: "idle" },
                ],
              },
            },
          }),
        ],
      },
    });

    expect(receipt.execution.taskTree).toMatchObject({
      driveStepCount: 4,
      directStepCount: 1,
      elasticStepCount: 1,
      societyStepCount: 1,
      parallelTeamExecutions: [{
        nodeId: "integrate",
        title: "Integrate workstreams",
        parallelTeams: [
          "roadmap/component workstream evidence synthesis",
          "memory workstream evidence synthesis",
        ],
      }],
    });
  });

  it("records lower-level task-tree direct, society, and elastic tool executions", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Coordinate direct, fixed society, and elastic society evidence.",
    });
    const route = { routeMode: "organism", source: "classifier" } as const;
    const routeControl = chatWorkflowTurnRouteControlMessage(route, choice);
    const planningContext = {
      planningIntent: "organism_entry",
      complexitySignals: ["full Omega capability", "society integration"],
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- society/direct synthesis: direct coordinator, elastic fork-join, or delegated society execution.",
      ].join("\n"),
      workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
    };

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route,
      ...(routeControl !== undefined ? { routeControl } : {}),
      run: {
        toolResults: [
          result({
            id: "direct-result",
            name: "run_task_tree_direct",
            content: {
              ok: true,
              mode: "direct",
              executes: true,
              planningContext,
              node: { id: "coordinate", lane: "direct" },
            },
          }),
          result({
            id: "society-result",
            name: "run_task_tree_society",
            content: {
              ok: true,
              mode: "society",
              executes: true,
              planningContext,
              node: { id: "integrate", lane: "society" },
            },
          }),
          result({
            id: "elastic-result",
            name: "run_task_tree_elastic",
            content: {
              ok: true,
              mode: "elastic",
              executes: true,
              planningContext,
              node: { id: "critique", lane: "society" },
            },
          }),
        ],
      },
    });

    expect(receipt.execution.taskTree).toMatchObject({
      expected: true,
      toolCalled: true,
      toolName: "run_task_tree_elastic",
      resultId: "elastic-result",
      phase: "elastic",
      directStepCount: 1,
      societyStepCount: 1,
      elasticStepCount: 1,
      planningContext: {
        planningIntent: "organism_entry",
        complexitySignalCount: 2,
        environmentCapabilities: ["society/direct synthesis"],
        workstreamContract: {
          protocol: "omega-chat-organism-workstream-contract/v0",
        },
      },
    });
  });

  it("records merge-pending task-tree execution with the merge request bridge", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Continue the task tree and merge reviewed coder work.",
    });
    const route = { routeMode: "organism", source: "classifier" } as const;
    const routeControl = chatWorkflowTurnRouteControlMessage(route, choice);

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route,
      ...(routeControl !== undefined ? { routeControl } : {}),
      run: {
        toolResults: [
          result({
            id: "task-tree-run",
            name: "run_task_tree",
            content: {
              ok: true,
              phase: "drive",
              stopReason: "drive_merge_pending",
              dispatch: { startedCount: 0 },
              drive: {
                stepCount: 2,
                finalStatus: {
                  complete: false,
                  mergePending: ["implement", "publish"],
                  mergePendingTasks: ["bg-implement", "bg-publish"],
                },
              },
            },
          }),
        ],
      },
    });

    expect(receipt).toMatchObject({
      execution: {
        taskTree: {
          toolCalled: true,
          toolName: "run_task_tree",
          stopReason: "drive_merge_pending",
          driveStepCount: 2,
          driveComplete: false,
          mergePendingNodeIds: ["implement", "publish"],
          mergePendingTaskIds: ["bg-implement", "bg-publish"],
          mergeRequestTool: "request_background_merge",
        },
      },
    });
  });

  it("records request_background_merge execution as workflow merge review evidence", () => {
    const choice = decideOrganismWorkflowChoice({ text: "review and merge bg-1" });

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route: { routeMode: "direct", source: "operator" },
      run: {
        toolResults: [
          result({
            id: "merge-review-result",
            name: "request_background_merge",
            content: {
              ok: true,
              mode: "main_governed_turn",
              taskId: "bg-1",
              artifactId: "artifact-bg-1",
              mergeCommand: "/merge-task bg-1",
            },
          }),
        ],
      },
    });

    expect(receipt).toMatchObject({
      routeMode: "direct",
      execution: {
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
    });
  });

  it("records elastic and fixed society member tool evidence from synthetic tool results", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Wire Omega through elastic and fixed society tool evidence.",
    });
    const route = { routeMode: "organism", source: "classifier" } as const;
    const routeControl = chatWorkflowTurnRouteControlMessage(route, choice);

    const receipt = buildChatWorkflowTurnReceipt({
      choice,
      route,
      ...(routeControl !== undefined ? { routeControl } : {}),
      run: {
        toolResults: [
          result({
            id: "task-tree-run",
            name: "run_task_tree",
            content: {
              phase: "drive",
              drive: { finalStatus: { complete: true } },
            },
          }),
          result({
            id: "elastic-u1-search",
            name: "elastic:file_search",
            content: {
              unitId: "u1",
              subtask: "inspect memory seam",
              tool: "file_search",
              result: { matches: 1 },
            },
          }),
          result({
            id: "society-m1-inspect-search",
            name: "society:file_search",
            content: {
              memberId: "integrator",
              subtaskId: "inspect",
              objective: "inspect fixed society seam",
              tool: "file_search",
              result: { matches: 1 },
            },
          }),
        ],
      },
    });

    expect(receipt.execution.memberTools).toEqual([
      {
        family: "elastic",
        toolName: "file_search",
        resultId: "elastic-u1-search",
        ok: true,
        unitId: "u1",
        task: "inspect memory seam",
      },
      {
        family: "society",
        toolName: "file_search",
        resultId: "society-m1-inspect-search",
        ok: true,
        memberId: "integrator",
        subtaskId: "inspect",
        task: "inspect fixed society seam",
      },
    ]);
  });

  it("records settled fixed or elastic society execution", () => {
    const choice = decideOrganismWorkflowChoice({ text: "compare three independent options" });
    const tree: SocietyTree = {
      rootId: "root",
      nodes: new Map([
        ["root", {
          id: "root",
          title: "elastic society",
          status: "ok",
          agents: [
            { id: "a1", label: "member 1", status: "ok", toolCount: 0 },
            { id: "a2", label: "member 2", status: "ok", toolCount: 1 },
          ],
          childIds: [],
        }],
      ]),
      totalAgents: 2,
      totalTools: 1,
      final: "joined answer",
    };

    expect(buildChatWorkflowSocietyTurnReceipt({
      choice,
      route: { routeMode: "auto", source: "auto" },
      societyRoute: "elastic",
      autoReason: "parallel work",
      tree,
      text: "joined answer",
      usage: { inputTokens: 100, outputTokens: 40 },
      memberToolResults: [
        result({
          id: "elastic-member-search",
          name: "elastic:file_search",
          content: {
            unitId: "a2",
            subtask: "compare evidence",
            tool: "file_search",
          },
        }),
      ],
      candidateReconciliation: CANDIDATE_RECONCILIATION,
      candidateResolution: CANDIDATE_RESOLUTION,
    })).toMatchObject({
      routeMode: "auto",
      source: "auto",
      routeControl: false,
      execution: {
        taskTree: {
          expected: false,
          toolCalled: false,
        },
        society: {
          expected: true,
          engaged: true,
          route: "elastic",
          autoReason: "parallel work",
          nodeCount: 1,
          totalAgents: 2,
          totalTools: 1,
          finalTextChars: 13,
          inputTokens: 100,
          outputTokens: 40,
        },
        memberTools: [
          {
            family: "elastic",
            toolName: "file_search",
            resultId: "elastic-member-search",
            unitId: "a2",
          },
        ],
        candidateReconciliation: CANDIDATE_RECONCILIATION,
        candidateResolution: CANDIDATE_RESOLUTION,
      },
    });
  });
});

it("retains fixed member observation timing and distinguishes denied plans without inventing old history", () => {
  const choice = decideOrganismWorkflowChoice({ text: "Review the workspace" });
  const receipt = buildChatWorkflowTurnReceipt({ choice, route: { routeMode: "organism", source: "classifier" },
    run: { toolResults: [
      { id: "current", name: "society:file_read", ok: true, content: { memberId: "reader", subtaskId: "inspect" },
        metadata: { societyMemberObservation: { plannedAtMs: 100, settledAtMs: 125 } } },
      { id: "denied", name: "society:framework_status", ok: false, content: {}, error: "budget refusal " + "x".repeat(1400),
        metadata: { runtimeToolCallBudgetDenied: true, societyMemberObservation: { plannedAtMs: 126, settledAtMs: 127 } } },
      { id: "final-only", name: "society:component_status", ok: false, content: {},
        metadata: { runtimeFinalizationToolCallDenied: true } },
      { id: "historical", name: "society:file_read", ok: true, content: {} },
    ] },
  });
  const rows = receipt.execution.memberTools!;
  expect(rows[0]).toMatchObject({ plannedAtMs: 100, settledAtMs: 125, executionStatus: "succeeded" });
  expect(rows[1]).toMatchObject({ plannedAtMs: 126, settledAtMs: 127, executionStatus: "skipped", skippedReason: "tool_budget_exhausted" });
  expect(rows[1]?.error?.length).toBe(1200);
  expect(rows[2]).toMatchObject({ executionStatus: "skipped", skippedReason: "final_response_only" });
  expect(rows[3]).not.toHaveProperty("plannedAtMs");
  expect(rows[3]).not.toHaveProperty("settledAtMs");
  expect(rows[3]).not.toHaveProperty("executionStatus");
});

it("records a member call the runtime did not run, on a declined or cut turn, as skipped with the turn's reason", () => {
  const choice = decideOrganismWorkflowChoice({ text: "Review the workspace" });
  const receipt = buildChatWorkflowTurnReceipt({ choice, route: { routeMode: "organism", source: "classifier" },
    run: { toolResults: [
      { id: "declined", name: "society:file_read", ok: false, content: null, error: "not run: the provider declined this turn",
        metadata: { runtimeNotRun: "provider_declined", providerReason: "refusal" } },
      { id: "cut", name: "society:file_read", ok: false, content: null,
        error: "not run: the provider stopped this turn at its output limit (length), so its tool calls may be cut short; send them again, fewer or smaller",
        metadata: { runtimeNotRun: "output_limit_stop", providerStopReason: "length" } },
      { id: "failed", name: "society:file_read", ok: false, content: {}, error: "ENOENT" },
    ] },
  });
  const rows = receipt.execution.memberTools!;
  expect(rows[0]).toMatchObject({ executionStatus: "skipped", skippedReason: "provider_declined", error: "not run: the provider declined this turn" });
  expect(rows[1]).toMatchObject({ executionStatus: "skipped", skippedReason: "output_limit_stop" });
  expect(rows[2]).toMatchObject({ executionStatus: "failed", error: "ENOENT" });
  expect(rows[2]).not.toHaveProperty("skippedReason");
});

describe("team members that failed", () => {
  const choice = decideOrganismWorkflowChoice({ text: "use the team: compare three options" });
  const tree: SocietyTree = {
    rootId: "root",
    nodes: new Map([
      ["root", {
        id: "root",
        title: "team",
        status: "failed",
        agents: [
          { id: "a1", label: "member 1", status: "failed", toolCount: 0 },
          { id: "a2", label: "member 2", status: "failed", toolCount: 1 },
        ],
        childIds: [],
      }],
    ]),
    totalAgents: 2,
    totalTools: 1,
  };

  it("are counted on the team receipt", () => {
    const receipt = buildChatWorkflowSocietyTurnReceipt({
      choice,
      route: { routeMode: "auto", source: "auto" },
      societyRoute: "fixed",
      tree,
      text: "",
      usage: { inputTokens: 10, outputTokens: 4 },
    });
    expect(receipt.execution.society).toMatchObject({ totalAgents: 2, failedAgents: 2 });
  });

  it("leave no failure count when every member finished", () => {
    const okTree: SocietyTree = {
      ...tree,
      nodes: new Map([["root", { ...tree.nodes.get("root")!, status: "ok", agents: tree.nodes.get("root")!.agents.map((agent) => ({ ...agent, status: "ok" as const })) }]]),
    };
    const receipt = buildChatWorkflowSocietyTurnReceipt({
      choice,
      route: { routeMode: "auto", source: "auto" },
      societyRoute: "fixed",
      tree: okTree,
      text: "answer",
      usage: { inputTokens: 10, outputTokens: 4 },
    });
    expect(receipt.execution.society).not.toHaveProperty("failedAgents");
  });

  it("stay on the receipt of the direct pass that answered after the team", () => {
    const team = buildChatWorkflowSocietyTurnReceipt({
      choice,
      route: { routeMode: "auto", source: "auto" },
      societyRoute: "fixed",
      tree,
      text: "",
      usage: { inputTokens: 10, outputTokens: 4 },
    }).execution.society!;
    const direct = buildChatWorkflowTurnReceipt({
      choice,
      route: { routeMode: "auto", source: "auto" },
      run: { toolResults: [{ id: "m1", name: "society:file_read", ok: true, content: { memberId: "a1" } }] },
      society: team,
    });
    expect(direct.execution.society).toEqual(team);
  });
});
