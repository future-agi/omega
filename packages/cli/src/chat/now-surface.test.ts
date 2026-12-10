import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  buildChatNowReceipt,
  createNowSlashCommand,
  formatChatNowReceipt
} from "./now-surface.js";
import { emptyChatActiveTurnQueueSnapshot, type ChatActiveTurnQueueSnapshot } from "./active-turn-command-queue.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import type { ChatHomeState } from "./home-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

const READY_STATE: ChatHomeState = {
  agentId: "omega-chat",
  model: "echo",
  providerId: "echo",
  workspaceRoot: "/tmp/omega-now",
  projectId: "omega-now",
  sessionId: "now-session",
  setupConfigured: true,
  isTty: true,
  historyMessages: 8,
  userTurns: 4,
  pinnedContexts: 2,
  backgroundTasks: 0
};

const WORKFLOW_RECEIPT: ChatWorkflowTurnReceipt = {
  protocol: "omega-chat-workflow-turn-receipt/v0",
  routeMode: "organism",
  source: "classifier",
  classifier: {
    route: "organism",
    reason: "multi-file implementation with verification",
    signalCount: 2,
    signals: ["multi-file or cross-component implementation", "tests, verification, or review"],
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
      dispatchStartedCount: 3,
      driveStepCount: 2,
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
      planningContext: {
        planningIntent: "organism_entry",
        complexitySignalCount: 2,
        complexitySignals: ["multi-file or cross-component implementation", "tests, verification, or review"],
        environmentSnapshotPresent: true,
        environmentSnapshotChars: 320,
        environmentCapabilities: ["organism control plane", "task-tree orchestration", "memory"],
      },
      continuation: {
        event: "task-tree:background:done",
        scheduleWhen: "on-event task-tree:background:done",
        prompt: "Continue the latest Omega task tree.",
        approvalRequired: true,
        driveLatest: true,
        driveRoute: "elastic",
      },
    },
  },
};

describe("now surface", () => {
  it("builds a command-only release cockpit receipt with one next command", async () => {
    const out = capture();
    const command = createNowSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getHome: () => READY_STATE,
      getAssistantText: () => "assistant reply",
      getEditCount: () => 1
    });

    await command.run("/today --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      now: {
        protocol: string;
        command: string;
        aliases: readonly string[];
        invokedAs: string;
        release: { phase: string; target: string; scope: string; backendBoundariesHidden: boolean };
        session: { setup: string; pinnedContexts: number; assistantAvailable: boolean; editCount: number };
        nextCommand: string;
        operatorLiveSummary: {
          state: string;
          activeTurn: { visible: boolean; command: string; statusline: string };
          queue: {
            status: string;
            command: string;
            totals: { queued: number; afterTurnCommands: number; nextTurnInputs: number; loopCommands: number };
            nextItem: string | null;
          };
          recovery: { preview: string; run: string; stop: readonly string[]; inspect: readonly string[] };
          nextCommand: string;
          noSideEffects: Record<string, boolean>;
        };
        queue: { protocol: string; status: string; totals: { queued: number; afterTurnCommands: number; nextTurnInputs: number; loopCommands: number } };
        organism: {
          protocol: string;
          status: string;
          nextCommand: string;
          routeControl: {
            command: string;
            startOrganism: string;
            startElastic: string;
            inspectLast: string;
          };
          laneEvidence: {
            lastReceiptAvailable: boolean;
            fullLaneMix: boolean;
            backgroundEvidence: boolean;
            directEvidence: boolean;
            societyEvidence: boolean;
            elasticEvidence: boolean;
          };
          lanes: Array<{ id: string; status: string; command: string; commands: readonly string[]; evidence: string }>;
          organs: Array<{ id: string; status: string; command: string; commands: readonly string[]; purpose: string }>;
          commandMap: Record<string, readonly string[]>;
          latestWorkflow: { summary: string; inspect: string; control: string };
        };
        workflow: {
          last: { protocol: string; available: boolean; summary: readonly string[]; execution: { modelTurn: boolean; pendingTurnQueued: boolean } };
          inspect: string;
          control: string;
        };
        priority: {
          protocol: string;
          policy: string;
          stages: Array<{ order: number; id: string; ownerCommand: string }>;
          next: readonly string[];
          safety: { modelTurn: boolean; runsShell: boolean; liveNetwork: boolean; writes: boolean };
        };
        liveTerminalUx: {
          protocol: string;
          sourceCommand: string;
          priorityStage: string;
          status: string;
          loadingStates: readonly string[];
          queuePolicy: Record<string, string>;
          recoveryCommands: readonly string[];
          failureRecoveryCommands: readonly string[];
          stopCommands: readonly string[];
          next: readonly string[];
          safety: Record<string, boolean>;
        };
        experience: {
          headline: string;
          releaseOrder: readonly string[];
          loadingStatesVisible: boolean;
          activeTurnQueueVisible: boolean;
          onboardingPath: readonly string[];
          commandHub: readonly string[];
          messagingMode: string;
          backendOnlyHidden: boolean;
        };
        terminalReceipt: {
          protocol: string;
          posture: string;
          headline: string;
          firstRunOnboarding: { status: string; command: string; path: readonly string[]; proofCommand: string; reason: string };
          activeQueue: {
            status: string;
            command: string;
            clearCommand: string;
            removeCommand: string;
            totals: { queued: number; afterTurnCommands: number; nextTurnInputs: number; loopCommands: number };
            items: Array<{ id: number; preview: string; kind: string; drain: string; token?: string; turnEffect?: string }>;
            overflow: number;
            reason: string;
          };
          loadingStreaming: {
            status: string;
            activity: string;
            command: string;
            statusCommand: string;
            statusline: string;
            queueChip: string;
            loadingStates: readonly string[];
            terminalStates: readonly string[];
            phaseSequence: readonly string[];
            streaming: { clearsActivityLineBeforeText: boolean; finalRender: string; duplicateStreamedText: boolean };
            stopCommands: readonly string[];
            recovery: { previewCommand: string; modelTurnCommand: string; inspect: readonly string[] };
          };
          operatorHints: {
            loading: string;
            active: string;
            queue: string;
            recovery: string;
            commands: string;
            handoff: string;
          };
          commandHub: {
            primary: readonly string[];
            firstRun: readonly string[];
            queue: readonly string[];
            components: readonly string[];
            inspect: readonly string[];
            release: readonly string[];
            handoff: readonly string[];
          };
          messaging: {
            status: string;
            mode: string;
            command: string;
            visibleAlternatives: readonly string[];
            hiddenReason: string;
            backendCalls: boolean;
            liveDeliveryChecked: boolean;
            oauthStarted: boolean;
            browserOpened: boolean;
            network: boolean;
          };
          releasePath: readonly string[];
          determinism: { source: string; backendCalls: boolean; runsShell: boolean; liveNetwork: boolean; writes: boolean; modelTurn: boolean };
        };
        lanes: Array<{ id: string; status: string; command: string; followUps: readonly string[] }>;
        sequence: readonly string[];
        safety: {
          receiptOnly: boolean;
          commandOnly: boolean;
          localChatLayerOnly: boolean;
          runsCommands: boolean;
          runsShell: boolean;
          liveNetwork: boolean;
          opensBrowser: boolean;
          startsOAuth: boolean;
          modelTurn: boolean;
        };
      };
    };
    expect(parsed.now).toMatchObject({
      protocol: "omega-chat-now/v0",
      command: "/now",
      aliases: ["/today", "/next-step", "/cockpit"],
      invokedAs: "/today",
      release: {
        phase: "M-1.R0",
        target: "ship-today",
        scope: "terminal-chat-layer",
        backendBoundariesHidden: true
      },
      nextCommand: "/release checklist --json"
    });
    expect(parsed.now.operatorLiveSummary).toEqual({
      state: "idle",
      activeTurn: {
        visible: false,
        command: "/activity --json",
        statusline: "status=<queued|running|streaming|retrying|blocked>",
        statusChip: "status=idle",
        queueChip: "queue=0/0next/0cmd"
      },
      queue: {
        status: "idle",
        command: "/queue --json",
        statusChip: "status=idle",
        queueChip: "queue=0/0next/0cmd",
        totals: { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 },
        nextItem: null
      },
      recovery: {
        preview: "/retry --json",
        run: "/retry",
        stop: ["/stop", "/cancel"],
        inspect: ["/history --json", "/last", "/status --json", "/activity --json"]
      },
      nextCommand: "/release checklist --json",
      noSideEffects: {
        receiptOnly: true,
        commandOnly: true,
        localChatLayerOnly: true,
        backendDelivery: false,
        runsShell: false,
        writes: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.now.queue).toEqual(expect.objectContaining({
      protocol: "omega-chat-active-turn-queue/v0",
      status: "idle",
      totals: { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 }
    }));
    expect(parsed.now.workflow).toMatchObject({
      last: {
        protocol: "omega-chat-workflow-route-receipt-inspection/v0",
        available: false,
        summary: ["no settled workflow route receipt yet"],
        execution: {
          modelTurn: false,
          pendingTurnQueued: false,
        },
      },
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
    });
    expect(parsed.now.organism).toEqual(expect.objectContaining({
      protocol: "omega-chat-organism-cockpit/v0",
      status: "ready-for-organism-turn",
      nextCommand: "/workflow elastic",
      routeControl: {
        command: "/route elastic|auto|direct|organism|society",
        startOrganism: "/workflow organism",
        startElastic: "/workflow elastic",
        inspectLast: "/route last --json",
      },
      laneEvidence: expect.objectContaining({
        lastReceiptAvailable: false,
        fullLaneMix: false,
        backgroundEvidence: false,
        directEvidence: false,
        societyEvidence: false,
        elasticEvidence: false,
      }),
      routeReadiness: {
        protocol: "omega-chat-organism-route-readiness/v0",
        status: "no-receipt",
        missing: ["background", "direct", "society", "elastic", "integration"],
        nextProofCommand: "/workflow elastic",
        proofCommands: ["/workflow elastic", "/workflow organism", "/workflow society", "/route last --json"],
        summary: "no settled workflow receipt yet; start with the elastic society route",
      },
    }));
    expect(parsed.now.organism.lanes.map((lane) => [lane.id, lane.status])).toEqual([
      ["background", "ready"],
      ["direct", "ready"],
      ["society", "ready"],
      ["elastic", "ready"],
      ["integration", "ready"],
    ]);
    expect(parsed.now.organism.commandMap.memoryAndTools).toEqual([
      "/memory --json",
      "/learned --json",
      "/capabilities --json",
      "/tools --json",
      "/mcp list --json",
    ]);
    expect(parsed.now.organism.commandMap.proofAndRuntime).toEqual([
      "harness_status",
      "/framework --json",
      "/why --json",
    ]);
    expect(parsed.now.organism.commandMap.componentAudit).toEqual([
      "/components --json",
      "/readiness --json",
      "/release matrix --json",
    ]);
    expect(parsed.now.session).toEqual(expect.objectContaining({
      setup: "configured",
      pinnedContexts: 2,
      assistantAvailable: true,
      editCount: 1
    }));
    expect(parsed.now.priority).toMatchObject({
      protocol: "omega-chat-release-priority/v0",
      policy: "pm-ordered-release-slices",
      stages: [
        expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
        expect.objectContaining({ order: 2, id: "required-components", ownerCommand: "/components --json" }),
        expect.objectContaining({ order: 3, id: "chat-ux", ownerCommand: "/activity --json" }),
        expect.objectContaining({ order: 4, id: "slash-commands", ownerCommand: "/commands --json" }),
        expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
      ],
      next: ["/instructions --json", "/components --json", "/activity --json", "/commands --json", "/release checklist --json"],
      safety: { modelTurn: false, runsShell: false, liveNetwork: false, writes: false }
    });
    expect(parsed.now.liveTerminalUx).toMatchObject({
      protocol: "omega-chat-live-terminal-ux/v0",
      sourceCommand: "/now --json",
      priorityStage: "chat-ux",
      status: "visible",
      loadingStates: ["waiting", "thinking", "tool", "composing", "retrying", "blocked"],
      queuePolicy: {
        commandOnlySlash: "drain-after-active-turn",
        promptText: "queue-next-turn",
        modelTurnSlash: "queue-next-turn",
        unknownSlash: "queue-next-turn",
        stopCancel: "abort-active-turn"
      },
      recoveryCommands: ["/activity --json", "/now --json", "/queue --json", "/retry --json", "/stop", "/cancel"],
      failureRecoveryCommands: ["/retry", "/retry --json", "/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json"],
      stopCommands: ["/stop", "/cancel"],
      next: expect.arrayContaining(["/activity --json", "/actions --json", "/status --json", "/terminal-setup --json", "/retry --json"]),
      safety: expect.objectContaining({ commandOnly: true, runsCommands: false, modelTurn: false })
    });
    expect(parsed.now.experience).toEqual({
      headline: "ready for release proof with visible loading, queue, commands, components, and handoff",
      releaseOrder: ["onboarding", "live-terminal", "commands", "components", "handoff"],
      loadingStatesVisible: true,
      activeTurnQueueVisible: true,
      onboardingPath: ["/home", "/instructions --json", "/onboarding --json", "/setup next --json", "/setup questions --json", "/setup bootstrap --write --yes --json", "/setup plan --answers .omega/setup.answers.json --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup check --json", "/setup verify --json", "/terminal-setup --json"],
      commandHub: ["/help", "/home", "/actions --json", "/quickstart", "/commands --json"],
      messagingMode: "manual-handoff-receipt",
      backendOnlyHidden: true
    });
    expect(parsed.now.terminalReceipt).toMatchObject({
      protocol: "omega-chat-now-terminal-receipt/v0",
      posture: "release-first",
      headline: "ready for release proof with visible loading, queue, commands, components, and handoff",
      firstRunOnboarding: {
        status: "complete",
        command: "/setup verify --json",
        path: ["/home", "/instructions --json", "/onboarding --json", "/setup next --json", "/setup questions --json", "/setup bootstrap --write --yes --json", "/setup plan --answers .omega/setup.answers.json --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup check --json", "/setup verify --json", "/terminal-setup --json"],
        proofCommand: "/setup verify --json"
      },
      activeQueue: {
        status: "idle",
        command: "/queue --json",
        clearCommand: "/queue clear",
        removeCommand: "/queue remove <id>",
        statusChip: "status=idle",
        queueChip: "queue=0/0next/0cmd",
        totals: { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 },
        items: [],
        overflow: 0
      },
      loadingStreaming: {
        status: "visible",
        activity: "idle",
        command: "/activity --json",
        statusCommand: "/status --json",
        statusChip: "status=idle",
        statusline: "status=<queued|running|streaming|retrying|blocked>",
        queueChip: "queue=0/0next/0cmd",
        queueTemplate: "queue=<total>/<next-turn>next/<after-turn>cmd",
        loadingStates: ["waiting", "thinking", "tool", "composing", "retrying", "blocked"],
        streaming: {
          clearsActivityLineBeforeText: true,
          finalRender: "append-missing-suffix-only",
          duplicateStreamedText: false
        },
        stopCommands: ["/stop", "/cancel"],
        recovery: expect.objectContaining({ previewCommand: "/retry --json", modelTurnCommand: "/retry" })
      },
      operatorHints: {
        loading: "waiting -> thinking -> tool -> composing -> retrying -> blocked | terminal queued -> running -> streaming -> retrying -> blocked -> recovery | final append-missing-suffix-only",
        active: "idle snapshot | active=no | status=idle | statusline status=<queued|running|streaming|retrying|blocked> | chip queue=0/0next/0cmd | inspect /activity --json",
        queue: "status=idle queue=0/0next/0cmd idle total=0 next=0 after=0 loop=0 | inspect /queue --json | clear /queue clear | remove /queue remove <id>",
        recovery: "preview /retry --json | run /retry | stop /stop | /cancel | inspect /history --json | /last | /status --json | /activity --json",
        commands: "next /release checklist --json | /components --json | /help now | /commands --json | /actions --json",
        handoff: "manual receipt only | /copy-context --json | /handoff --json | no backend delivery check"
      },
      messaging: {
        status: "backend-dependent-hidden",
        mode: "manual-handoff-receipt",
        command: "/copy-context --json",
        visibleAlternatives: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"],
        backendCalls: false,
        liveDeliveryChecked: false,
        oauthStarted: false,
        browserOpened: false,
        network: false
      },
      determinism: {
        source: "local-chat-state",
        backendCalls: false,
        runsShell: false,
        liveNetwork: false,
        writes: false,
        modelTurn: false
      }
    });
    expect(parsed.now.terminalReceipt.commandHub).toEqual({
      primary: ["/release checklist --json", "/home", "/quickstart", "/activity --json", "/actions --json", "/commands --json"],
      firstRun: ["/instructions --json", "/onboarding --json", "/setup questions --json", "/setup bootstrap --write --yes --json", "/setup plan --answers .omega/setup.answers.json --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup verify --json", "/terminal-setup --json", "/setup wizard"],
      queue: ["/queue --json", "/queue clear", "/queue remove <id>", "/activity --json"],
      components: CHAT_FRAMEWORK_ORGAN_COMMANDS,
      inspect: ["/home", "/status --json", "/activity --json", "/components --json", "/actions --json"],
      release: [...CHAT_FRAMEWORK_ORGAN_COMMANDS, "/release checklist --json", "/release evidence --json", "/release package --json"],
      handoff: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
    });
    expect(parsed.now.terminalReceipt.releasePath).toEqual(parsed.now.sequence);
    expect(parsed.now.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "queue", status: "ready", command: "/queue --json" }),
      expect.objectContaining({ id: "setup", status: "ready", command: "/setup verify --json" }),
      expect.objectContaining({ id: "context", status: "ready", command: "/context --json" }),
      expect.objectContaining({ id: "live-terminal", status: "ready", command: "/activity --json" }),
      expect.objectContaining({ id: "components", status: "ready", command: "/components --json" }),
      expect.objectContaining({ id: "actions", status: "ready", command: "/actions --json" }),
      expect.objectContaining({ id: "messaging", status: "optional", command: "/copy-context --json" }),
      expect.objectContaining({ id: "release", status: "proof", command: "/release checklist --json" }),
      expect.objectContaining({ id: "handoff", status: "proof", command: "/copy-context --json" })
    ]));
    expect(parsed.now.sequence).toEqual([
      "/release checklist --json",
      "/queue --json",
      "/setup verify --json",
      "/context next --json",
      "/activity --json",
      "/components --json",
      "/actions --json",
      "/copy-context --json",
      "/handoff --json"
    ]);
    expect(parsed.now.safety).toEqual({
      receiptOnly: true,
      commandOnly: true,
      localChatLayerOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false,
      opensBrowser: false,
      startsOAuth: false,
      modelTurn: false
    });
  });

  it("includes the latest workflow receipt in the cockpit when available", () => {
    const fixedTeamWorkflowReceipt: ChatWorkflowTurnReceipt = {
      ...WORKFLOW_RECEIPT,
      execution: {
        ...WORKFLOW_RECEIPT.execution,
        taskTree: {
          ...WORKFLOW_RECEIPT.execution.taskTree,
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
        },
      },
    };
    const receipt = buildChatNowReceipt({
      state: READY_STATE,
      assistantText: "assistant",
      editCount: 0,
      workflowReceipt: fixedTeamWorkflowReceipt,
    });

    expect(receipt.workflow.last).toMatchObject({
      protocol: "omega-chat-workflow-route-receipt-inspection/v0",
      available: true,
      selector: "last",
      receipt: {
        routeMode: "organism",
        source: "classifier",
        execution: {
          modelTurn: true,
          suggestedTool: "run_task_tree",
          taskTree: {
            expected: true,
            toolCalled: true,
            phase: "drive",
            stopReason: "background-started",
          },
        },
      },
    });
    expect(receipt.workflow.last.summary).toEqual(expect.arrayContaining([
      "route: organism (classifier)",
      "suggested tool: run_task_tree",
      "organism: lanes full; organs full; control plane yes; society evidence yes",
      "task-tree: expected yes; called yes; tool drive_task_tree; phase drive; stop background-started; dispatch 3; drive 2",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes",
      "parallel society executed: integrate 2 teams",
      "parallel society: integrate 2 teams",
      "planning: intent organism_entry; signals 2; snapshot 320 chars; capabilities organism control plane,task-tree orchestration,memory",
      "continuation: task-tree:background:done; schedule on-event task-tree:background:done; approval required",
    ]));
    expect(receipt.organism).toEqual(expect.objectContaining({
      status: "full-organism-proven",
      nextCommand: "/task-tree drive --route elastic --wait-ms 1500 --max-steps 3",
      laneEvidence: expect.objectContaining({
        fullLaneMix: true,
        backgroundEvidence: true,
        directEvidence: true,
        societyEvidence: true,
        elasticEvidence: true,
      }),
      routeReadiness: expect.objectContaining({
        status: "proven",
        nextProofCommand: "/route last --json",
      }),
    }));
    expect(receipt.organism.lanes.map((lane) => [lane.id, lane.status])).toEqual([
      ["background", "proven"],
      ["direct", "proven"],
      ["society", "proven"],
      ["elastic", "proven"],
      ["integration", "proven"],
    ]);
    expect(formatChatNowReceipt(receipt, false)).toContain("workflow parallel society executed: integrate 2 teams | inspect=/route last --json");
    expect(formatChatNowReceipt(receipt, false)).toContain(
      "full-organism-proven next=/task-tree drive --route elastic --wait-ms 1500 --max-steps 3",
    );
    expect(formatChatNowReceipt(receipt, false)).toContain("readiness proven next=/route last --json missing=none");
    expect(receipt.organism.nextCommand).toBe("/task-tree drive --route elastic --wait-ms 1500 --max-steps 3");
  });

  it("promotes task-tree organ coverage in compact human workflow summary", () => {
    const text = formatChatNowReceipt(buildChatNowReceipt({
      state: READY_STATE,
      assistantText: "assistant",
      editCount: 0,
      workflowReceipt: WORKFLOW_RECEIPT,
    }), false);

    expect(text).toContain("workflow organism: lanes full; organs full; control plane yes; society evidence no | inspect=/route last --json");
    expect(text).not.toContain("workflow lanes:");
    expect(text).not.toContain("workflow planning:");
    expect(text).not.toContain("workflow continuation:");
  });

  it("promotes connector app organ evidence in the cockpit without connector ids", () => {
    const connectorReceipt: ChatWorkflowTurnReceipt = {
      ...WORKFLOW_RECEIPT,
      execution: {
        ...WORKFLOW_RECEIPT.execution,
        taskTree: {
          ...WORKFLOW_RECEIPT.execution.taskTree,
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
    };
    const receipt = buildChatNowReceipt({
      state: READY_STATE,
      assistantText: "assistant",
      editCount: 0,
      workflowReceipt: connectorReceipt,
    });

    expect(receipt.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism: lanes full; organs full; control plane yes; society evidence no; connector apps mapped 1",
      "organs: external research 1; runtime organs 1; capability map 1; connector apps 1; covered 4; full-stack organs yes",
    ]));

    const text = formatChatNowReceipt(receipt, false);
    expect(text).toContain(
      "workflow organism: lanes full; organs full; control plane yes; society evidence no; connector apps mapped 1 | inspect=/route last --json",
    );
  });

  it("promotes member tool evidence in compact human workflow summary", () => {
    const text = formatChatNowReceipt(buildChatNowReceipt({
      state: READY_STATE,
      assistantText: "assistant",
      editCount: 0,
      workflowReceipt: {
        ...WORKFLOW_RECEIPT,
        execution: {
          ...WORKFLOW_RECEIPT.execution,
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
              ok: true,
              memberId: "m1",
            },
          ],
        },
      },
    }), false);

    expect(text).toContain("workflow member tools: elastic:file_search x1 ok; society:file_search x1 ok | inspect=/route last --json");
    expect(text).not.toContain("workflow route: organism");
  });

  it("promotes task-tree preflight next actions above healthy-looking organism evidence", () => {
    const text = formatChatNowReceipt(buildChatNowReceipt({
      state: READY_STATE,
      assistantText: "assistant",
      editCount: 0,
      workflowReceipt: {
        ...WORKFLOW_RECEIPT,
        execution: {
          ...WORKFLOW_RECEIPT.execution,
          taskTree: {
            ...WORKFLOW_RECEIPT.execution.taskTree,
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
      },
    }), false);

    expect(text).toContain(
      "workflow needs setup: next action Do not claim full Omega organism integration until these status organs are visible: framework_status. | inspect=/route last --json",
    );
    expect(text).not.toContain("workflow organism: lanes full");
  });

  it("promotes direct organism_status next actions above member-tool evidence", () => {
    const text = formatChatNowReceipt(buildChatNowReceipt({
      state: READY_STATE,
      assistantText: "assistant",
      editCount: 0,
      workflowReceipt: {
        ...WORKFLOW_RECEIPT,
        execution: {
          ...WORKFLOW_RECEIPT.execution,
          organismStatus: {
            toolCalled: true,
            toolName: "organism_status",
            resultId: "organism-status",
            ok: true,
            fullCapabilityVisible: false,
            statusOrgansReady: false,
            nextActions: [
              "Call realtime_status before claiming realtime continuity.",
            ],
          },
          memberTools: [{
            family: "elastic",
            toolName: "file_search",
            resultId: "elastic-search",
            ok: true,
          }],
        },
      },
    }), false);

    expect(text).toContain(
      "workflow needs setup: next action Call realtime_status before claiming realtime continuity. | inspect=/route last --json",
    );
    expect(text).not.toContain("workflow member tools:");
  });

  it("prioritizes queued active-turn work before setup or new work", () => {
    const receipt = buildChatNowReceipt({
      state: {
        ...READY_STATE,
        setupConfigured: false,
        pinnedContexts: 0
      },
      assistantText: "",
      editCount: 0,
      queueSnapshot: queuedSnapshot()
    });

    expect(receipt.nextCommand).toBe("/queue --json");
    expect(receipt.operatorLiveSummary).toMatchObject({
      state: "active",
      activeTurn: {
        visible: true,
        command: "/activity --json"
      },
      queue: {
        status: "active-queued",
        command: "/queue --json",
        totals: { queued: 2, afterTurnCommands: 1, nextTurnInputs: 1, loopCommands: 0 },
        nextItem: "#1 command-only-slash/after-active-turn /status --json"
      },
      recovery: {
        preview: "/retry --json",
        run: "/retry"
      },
      nextCommand: "/queue --json",
      noSideEffects: {
        backendDelivery: false,
        runsShell: false,
        writes: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(receipt.experience.headline).toBe("clear or review 2 queued active-turn items before new work");
    expect(receipt.queue.totals).toEqual({ queued: 2, afterTurnCommands: 1, nextTurnInputs: 1, loopCommands: 0 });
    expect(receipt.terminalReceipt.activeQueue).toMatchObject({
      status: "active-queued",
      command: "/queue --json",
      totals: { queued: 2, afterTurnCommands: 1, nextTurnInputs: 1, loopCommands: 0 },
      items: [
        { id: 1, preview: "/status --json", kind: "command-only-slash", drain: "after-active-turn", token: "/status", turnEffect: "command-only" },
        { id: 2, preview: "write tests next", kind: "next-turn-prompt", drain: "next-model-turn" }
      ],
      overflow: 0
    });
    expect(receipt.terminalReceipt.activeQueue.reason).toBe("queued active-turn input is surfaced before setup, release proof, or new prompts");
    expect(receipt.terminalReceipt.commandHub.primary[0]).toBe("/queue --json");
    expect(receipt.terminalReceipt.loadingStreaming.activity).toBe("active");
    expect(receipt.terminalReceipt.operatorHints.active).toContain("active turn visible | active=yes");
    expect(receipt.terminalReceipt.operatorHints.queue).toBe("status=active-queued queue=2/1next/1cmd active-queued total=2 next=1 after=1 loop=0 | inspect /queue --json | clear /queue clear | remove /queue remove <id>");
    expect(receipt.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "queue",
        status: "next",
        command: "/queue --json",
        followUps: ["/queue clear", "/queue remove <id>", "/activity --json"]
      }),
      expect.objectContaining({ id: "setup", status: "next", command: "/onboarding --json" }),
      expect.objectContaining({ id: "context", status: "next", command: "/context next --json" })
    ]));
    expect(receipt.sequence[0]).toBe("/queue --json");
    expect(receipt.sequence.filter((command) => command === "/queue --json")).toHaveLength(1);
  });

  it("surfaces an active turn even when no active-turn input is queued", () => {
    const receipt = buildChatNowReceipt({
      state: READY_STATE,
      assistantText: "assistant reply",
      editCount: 0,
      queueSnapshot: activeEmptySnapshot()
    });

    expect(receipt.operatorLiveSummary).toMatchObject({
      state: "active",
      activeTurn: {
        visible: true,
        command: "/activity --json",
        statusline: "status=<queued|running|streaming|retrying|blocked>"
      },
      queue: {
        status: "active-empty",
        command: "/queue --json",
        totals: { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 },
        nextItem: null
      }
    });
    expect(receipt.terminalReceipt.activeQueue).toMatchObject({
      status: "active-empty",
      command: "/queue --json",
      totals: { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 },
      items: [],
      overflow: 0,
      reason: "no active-turn input is waiting; the queue command stays visible for inspection"
    });
    expect(receipt.terminalReceipt.loadingStreaming.activity).toBe("active");
    expect(receipt.terminalReceipt.operatorHints.active).toContain("active turn visible | active=yes");
    expect(receipt.terminalReceipt.operatorHints.queue).toBe("status=active-empty queue=0/0next/0cmd active-empty total=0 next=0 after=0 loop=0 | inspect /queue --json | clear /queue clear | remove /queue remove <id>");
    expect(receipt.terminalReceipt.commandHub.primary).toContain("/activity --json");
    expect(receipt.sequence).toContain("/activity --json");
  });

  it("prioritizes missing context after setup because release proof is blocked without it", () => {
    const receipt = buildChatNowReceipt({
      state: {
        ...READY_STATE,
        setupConfigured: true,
        pinnedContexts: 0,
        backgroundTasks: 0
      },
      assistantText: "",
      editCount: 0
    });

    expect(receipt.nextCommand).toBe("/context next --json");
    expect(receipt.experience.headline).toBe("pin project context before release proof");
    expect(receipt.operatorLiveSummary.nextCommand).toBe("/context next --json");
    expect(receipt.terminalReceipt.commandHub.primary[0]).toBe("/context next --json");
    expect(receipt.terminalReceipt.operatorHints.commands).toBe("next /context next --json | /components --json | /help now | /commands --json | /actions --json");
    expect(receipt.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "setup", status: "ready", command: "/setup verify --json" }),
      expect.objectContaining({
        id: "context",
        status: "next",
        command: "/context next --json",
        reason: "release proof needs pinned project context; inspect what to pin before the first coding turn"
      }),
      expect.objectContaining({ id: "components", status: "ready", command: "/components --json" }),
      expect.objectContaining({
        id: "release",
        status: "blocked",
        command: "/context next --json",
        reason: "release proof is blocked until project context is pinned"
      }),
      expect.objectContaining({
        id: "handoff",
        status: "blocked",
        command: "/context next --json",
        reason: "handoff proof needs pinned context or completed work first"
      })
    ]));
    expect(receipt.sequence[0]).toBe("/context next --json");
    expect(receipt.sequence).toContain("/release checklist --json");
  });

  it("prioritizes first-run setup and context before release proof", () => {
    const receipt = buildChatNowReceipt({
      state: {
        ...READY_STATE,
        setupConfigured: false,
        pinnedContexts: 0,
        backgroundTasks: 3
      },
      assistantText: "",
      editCount: 0
    });

    expect(receipt.nextCommand).toBe("/onboarding --json");
    expect(receipt.experience.headline).toBe("finish first-run onboarding before release proof");
    expect(receipt.terminalReceipt.firstRunOnboarding).toMatchObject({
      status: "required",
      command: "/onboarding --json",
      path: ["/home", "/instructions --json", "/onboarding --json", "/setup next --json", "/setup questions --json", "/setup bootstrap --write --yes --json", "/setup plan --answers .omega/setup.answers.json --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup check --json", "/setup verify --json", "/terminal-setup --json"],
      proofCommand: "/setup verify --json",
      reason: "first-run onboarding is the release gate before model work, OAuth, or app delivery"
    });
    expect(receipt.terminalReceipt.commandHub.primary[0]).toBe("/onboarding --json");
    expect(receipt.terminalReceipt.loadingStreaming.activity).toBe("active");
    expect(receipt.terminalReceipt.messaging.status).toBe("backend-dependent-hidden");
    expect(receipt.terminalReceipt.messaging.backendCalls).toBe(false);
    expect(receipt.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "setup", status: "next", command: "/onboarding --json" }),
      expect.objectContaining({ id: "context", status: "next", command: "/context next --json" }),
      expect.objectContaining({ id: "live-terminal", status: "active", command: "/activity --json" }),
      expect.objectContaining({ id: "actions", status: "waiting", command: "/actions --json" }),
      expect.objectContaining({ id: "release", status: "blocked", command: "/onboarding --json" })
    ]));
    expect(receipt.sequence[0]).toBe("/onboarding --json");
  });

  it("renders the full /now --debug view without surfacing backend-only commands", () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const text = formatChatNowReceipt(buildChatNowReceipt({
      state: READY_STATE,
      assistantText: "assistant",
      editCount: 0
    }), false);

    expect(text).toContain("now:");
    expect(text).toContain("next     /release checklist --json");
    expect(text).toContain("live     state=idle active=no next=/release checklist --json | status=idle queue=0/0next/0cmd | queue=idle total=0 | recovery=/retry --json then /retry | no side effects");
    expect(text).toContain("queued=0");
    expect(text).toContain("onboard complete /setup verify --json - first-run setup is complete; keep the local setup proof visible");
    expect(text).toContain("terminal idle snapshot | active=no | status=idle | statusline status=<queued|running|streaming|retrying|blocked> | chip queue=0/0next/0cmd | inspect /activity --json");
    expect(text).toContain("organism:");
    expect(text).toContain("ready-for-organism-turn next=/workflow elastic");
    expect(text).toContain("route /route elastic|auto|direct|organism|society | start /workflow elastic | organism /workflow organism");
    expect(text).toContain("readiness no-receipt next=/workflow elastic missing=background,direct,society,elastic,integration");
    expect(text).toContain("lanes background:ready | direct:ready | society:ready | elastic:ready | integration:ready");
    expect(text).toContain("organs workflow:/route last --json | task-distribution:/task-tree --json | society:/society --json | memory-context:/memory --json | tools-mcp:/capabilities --json | harness-proof:harness_status | framework-runtime:/framework --json | component-audit:/components --json");
    expect(text).toContain("workflow no settled workflow route receipt yet | inspect=/route last --json | control=/route elastic|auto|direct|organism|society");
    expect(text).toContain("loading  waiting -> thinking -> tool -> composing -> retrying -> blocked");
    expect(text).toContain("terminal queued -> running -> streaming -> retrying -> blocked -> recovery");
    expect(text).toContain("final append-missing-suffix-only");
    expect(text).toContain("queue    status=idle queue=0/0next/0cmd idle total=0 next=0 after=0 loop=0 | inspect /queue --json | clear /queue clear | remove /queue remove <id>");
    expect(text).toContain("recover  preview /retry --json | run /retry | stop /stop | /cancel | inspect /history --json | /last | /status --json | /activity --json");
    expect(text).toContain("hub      /release checklist --json | /home | /quickstart | /activity --json | /actions --json | /commands --json");
    expect(text).toContain(`parts    ${CHAT_FRAMEWORK_ORGAN_COMMANDS.join(" | ")}`);
    expect(text).toContain("priority 1. First-run setup  ->  2. Live status  ->  3. Component audit  ->  4. Manual handoff  ->  5. Release readiness  ->  6. Actions");
    expect(text).toContain("user ux  ready for release proof with visible loading, queue, commands, components, and handoff");
    expect(text).toContain("hint     next /release checklist --json | /components --json | /help now | /commands --json | /actions --json");
    expect(text).toContain("policy   command-only slash drains after active turn; prompts queued as next turn; stop/cancel aborts current turn not queued; no shell/network/model turn");
    expect(text).toContain("handoff  manual receipt only | /copy-context --json | /handoff --json | no backend delivery check");
    expect(text).toContain("message  backend-dependent-hidden | manual-handoff-receipt; backend-only delivery hidden | backend calls=false | use /copy-context --json");
    expect(text).not.toContain("/connect messaging --json");
    expect(text).toContain("Components    /components --json");
    expect(text).toContain("Live terminal /activity --json");
    expect(text).toContain("sequence /release checklist --json");
    expect(text).toContain("release-first | deterministic local chat state | no backend calls");
    expect(text).toContain("no model turn | no shell | no network | no writes | no OAuth/browser");
    expect(text).toContain("Search: /help now");
    expect(text).not.toContain("/ultraplan");
    expect(text).not.toMatch(/install.*app/i);
  });

  // TUI-B09 (X19, audit FR-10, run s36-startcmds-80: /now printed 93 lines at 80x24, "release  M-1.R0 ship-today |
  // terminal-chat-layer", "organism:", "user ux  finish first-run onboarding before release proof").
  it("prints three lines by default: the model, the next step and the running work", async () => {
    const out = capture();
    const command = createNowSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getHome: () => READY_STATE,
      getAssistantText: () => "",
      getEditCount: () => 0
    });

    await command.run("/now", undefined as never);

    expect(out.text()).toBe([
      "",
      "  model    echo, the offline stand-in (no real model answers)",
      "  next     /getstarted — connect a model, then type a task",
      "  running  nothing",
      ""
    ].join("\n"));
    expect(out.text()).not.toMatch(/release|organism|receipt|M-1/u);
  });

  it("names the running work and the queue first when a reply is in progress", async () => {
    const out = capture();
    const command = createNowSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getHome: () => ({ ...READY_STATE, model: "gemini-3.5-flash", providerId: "vertex", backgroundTasks: 1 }),
      getAssistantText: () => "",
      getEditCount: () => 0,
      getQueueSnapshot: queuedSnapshot
    });

    await command.run("/today", undefined as never);

    expect(out.text().split("\n").filter((line) => line.length > 0)).toEqual([
      "  model    gemini-3.5-flash (vertex)",
      "  next     /queue — 2 messages waiting for the current reply",
      "  running  a reply · 1 background task · 2 queued messages"
    ]);
  });

  it("says to type a task when a real model is idle", async () => {
    const out = capture();
    const command = createNowSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getHome: () => ({ ...READY_STATE, model: "gemini-3.5-flash", providerId: "vertex" }),
      getAssistantText: () => "",
      getEditCount: () => 0
    });

    await command.run("/now", undefined as never);

    expect(out.text().split("\n").filter((line) => line.length > 0)).toEqual([
      "  model    gemini-3.5-flash (vertex)",
      "  next     type a task, or /help for commands",
      "  running  nothing"
    ]);
  });

  it("keeps the full state behind /now --debug", async () => {
    const out = capture();
    const command = createNowSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getHome: () => READY_STATE,
      getAssistantText: () => "",
      getEditCount: () => 0
    });

    await command.run("/now --debug", undefined as never);

    expect(out.text()).toContain("  now:");
    expect(out.text()).toContain("    lanes:");
    expect(out.text()).toContain("Search: /help now");
  });

  it("rejects unexpected args without starting work", async () => {
    const out = capture();
    const command = createNowSlashCommand({
      io: { stdout: out.stdout },
      json: true,
      getHome: () => READY_STATE,
      getAssistantText: () => "",
      getEditCount: () => 0
    });

    await command.run("/now release --json", undefined as never);

    expect(JSON.parse(out.text()) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/now",
        reason: "unexpected-arguments",
        args: "release"
      })
    });
  });
});

function queuedSnapshot(): ChatActiveTurnQueueSnapshot {
  return {
    ...emptyChatActiveTurnQueueSnapshot(),
    status: "active",
    activeTurn: true,
    totals: {
      queued: 2,
      afterTurnCommands: 1,
      nextTurnInputs: 1,
      loopCommands: 0
    },
    items: [
      {
        id: 1,
        input: "/status --json",
        preview: "/status --json",
        kind: "command-only-slash",
        disposition: "consume",
        drain: "after-active-turn",
        token: "/status",
        turnEffect: "command-only"
      },
      {
        id: 2,
        input: "write tests next",
        preview: "write tests next",
        kind: "next-turn-prompt",
        disposition: "queue",
        drain: "next-model-turn"
      }
    ]
  };
}

function activeEmptySnapshot(): ChatActiveTurnQueueSnapshot {
  return {
    ...emptyChatActiveTurnQueueSnapshot(),
    status: "active",
    activeTurn: true
  };
}
