import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildChatHomeReceipt,
  createHomeSlashCommand,
  formatChatHomeReceipt,
  type ChatHomeState
} from "./home-surface.js";
import { displayChatCommandForHuman } from "./command-center.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";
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

const HOME_STATE: ChatHomeState = {
  agentId: "omega-chat",
  model: "echo",
  providerId: "echo",
  workspaceRoot: "/tmp/omega-home",
  projectId: "omega-home",
  sessionId: "home-session",
  setupConfigured: true,
  isTty: true,
  historyMessages: 4,
  userTurns: 2,
  pinnedContexts: 3,
  backgroundTasks: 1
};

const firstRunSetupDisplayCommands = CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS.map(displayChatCommandForHuman);
const homeOnboardingCommandLine = `onboarding ${firstRunSetupDisplayCommands.join(" | ")}`;
const homeHandoffCommandLine = `handoff    ${CHAT_MANUAL_HANDOFF_COMMANDS.map(displayChatCommandForHuman).join(" | ")}`;
const homeReleaseV1NextCommands = [
  ...CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS,
  "/now --json",
  "/components --json",
  "/copy-context --json",
  "/readiness --json",
  "/release checklist --json",
  "/actions --json"
] as const;

function workflowReceipt(overrides: Partial<ChatWorkflowTurnReceipt> = {}): ChatWorkflowTurnReceipt {
  return {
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
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "drive_task_tree",
        phase: "drive",
        stopReason: "background-started",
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
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("home surface", () => {
  it("builds a command-only JSON receipt for the terminal control center", async () => {
    const out = capture();
    const command = createHomeSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getHome: () => HOME_STATE
    });

    await command.run("/dashboard --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      home: {
        protocol: string;
        command: string;
        aliases: readonly string[];
        invokedAs: string;
        session: { id: string; setup: string; turns: number; pinnedContexts: number; backgroundTasks: number };
        primaryActions: Array<{ id: string; status: string; command: string }>;
        readiness: {
          protocol: string;
          status: string;
          next: string;
          items: Array<{ id: string; label: string; status: string; command: string; detail: string }>;
          safety: { receiptOnly: boolean; commandsNotExecuted: boolean; localCommandsOnly: boolean };
        };
        firstRunGuide: {
          protocol: string;
          status: string;
          nextCommand: string;
          headline: string;
          primaryPath: readonly string[];
          steps: Array<{ order: number; id: string; status: string; command: string; writes: boolean; requiresConfirmation: boolean }>;
          reviewGate: { dryRun: string; apply: string; wizard: string; writesOnlyAfterReview: boolean; summary: string };
          proof: { commands: readonly string[]; summary: string };
          handoff: { command: string; delivery: string; liveDelivery: string; backendDeliveryHidden: boolean };
          recovery: { inspectAnytime: readonly string[]; restart: string; help: readonly string[] };
          safety: { receiptOnly: boolean; commandOnly: boolean; commandsNotExecuted: boolean; writesByDefault: boolean; confirmedWriteCommands: readonly string[]; liveNetwork: boolean; modelTurn: boolean };
        };
        firstRunPath: {
          protocol: string;
          status: string;
          next: string;
          steps: Array<{ id: string; label: string; status: string; command: string; detail: string }>;
          deliveryBoundary: {
            defaultMessagingDelivery: string;
            liveMessagingDelivery: string;
            backendRequiredDelivery: string;
          };
          safety: Record<string, boolean>;
        };
        frameworkOrgans: Array<{
          id: string;
          label: string;
          status: string;
          command: string;
          commands: readonly string[];
          userValue: string;
          safety: Record<string, boolean>;
        }>;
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
        onboardingPath: {
          protocol: string;
          status: string;
          next: string;
          source: string;
          entrypoint: string;
          aliases: readonly string[];
          nextEntrypoints: readonly string[];
          canonicalCommands: Record<string, string>;
          stages: Array<{ number: number; id: string; label: string; command: string; writes: boolean; requiresConfirmation: boolean }>;
          answerFile: string;
          answerFileBootstrap: { protocol: string; answerFile: string; commands: Record<string, string> };
          automation: {
            start: string;
            inspect: string;
            bootstrap: string;
            dryRun: string;
            apply: string;
            check: string;
            verify: string;
            smoke: string;
            progress: string;
          };
          proofCommands: readonly string[];
          routeInspectionCommands: readonly string[];
          safeNextCommands: readonly string[];
          safety: {
            receiptOnly: boolean;
            commandsNotExecuted: boolean;
            writesByDefault: boolean;
            applyRequiresConfirmation: boolean;
            wizardWritesProjectConfig: boolean;
            startsServer: boolean;
            readsSecrets: boolean;
            liveNetworkByDefault: boolean;
            modelTurnByDefault: boolean;
          };
        };
        messagingHandoff: {
          protocol: string;
          status: string;
          delivery: string;
          liveDelivery: string;
          primaryCommand: string;
          handoffCommand: string;
          verifyCommands: string[];
          path: string[];
          fallback: { clipboardUnavailable: string; command: string };
          safety: { commandsNotExecuted: boolean; startsOAuth: boolean; opensBrowser: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        shipPath: {
          protocol: string;
          status: string;
          next: string;
          commands: readonly string[];
          proofCommands: readonly string[];
          handoffCommands: readonly string[];
          safety: { commandsNotExecuted: boolean; commandSafetyVariesByCommand: boolean };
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
          visibleIn: readonly string[];
          safety: Record<string, boolean>;
        };
        priority: {
          protocol: string;
          sourceCommand: string;
          policy: string;
          stages: Array<{ order: number; id: string; label: string; ownerCommand: string }>;
          next: readonly string[];
          safety: Record<string, boolean>;
        };
        lanes: Array<{ id: string; commands: readonly string[] }>;
        shortcuts: Array<{ key: string; aliases: readonly string[]; command: string }>;
        safety: {
          receiptOnly: boolean;
          commandOnly: boolean;
          runsCommands: boolean;
          writes: boolean;
          runsShell: boolean;
          readsSecrets: boolean;
          liveNetwork: boolean;
          modelTurn: boolean;
        };
      };
    };
    expect(parsed.home).toEqual(expect.objectContaining({
      protocol: "omega-chat-home/v0",
      command: "/home",
      aliases: ["/dashboard", "/menu"],
      invokedAs: "/dashboard"
    }));
    expect(parsed.home.session).toEqual(expect.objectContaining({
      id: "home-session",
      setup: "configured",
      turns: 2,
      pinnedContexts: 3,
      backgroundTasks: 1
    }));
    expect(parsed.home.primaryActions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "setup", label: "Onboarding", status: "ready", command: "/setup verify --json" }),
      expect.objectContaining({ id: "status", label: "Live status", status: "ready", command: "/now --json" }),
      expect.objectContaining({ id: "components", label: "Component audit", status: "ready", command: "/components --json" }),
      expect.objectContaining({ id: "connect", label: "Handoff", status: "optional", command: "/copy-context --json" }),
      expect.objectContaining({ id: "release", label: "Release readiness", status: "proof", command: "/release checklist --json" }),
      expect.objectContaining({ id: "actions", label: "Actions", status: "ready", command: "/actions --json" }),
      expect.objectContaining({ id: "commands", label: "Commands / help", status: "ready", command: "/quickstart" }),
      expect.objectContaining({ id: "handoff", status: "proof", command: "/copy-context --json" })
    ]));
    expect(parsed.home.primaryActions.map((action) => action.id)).toEqual([
      "setup",
      "status",
      "components",
      "connect",
      "release",
      "actions",
      "commands",
      "handoff"
    ]);
    expect(parsed.home.readiness).toEqual(expect.objectContaining({
      protocol: "omega-chat-home-readiness/v0",
      status: "ready",
      next: "/now --json",
      items: [
        expect.objectContaining({ id: "setup", status: "ready", command: "/setup verify --json" }),
        expect.objectContaining({ id: "context", status: "ready", command: "/context --json", detail: "3 pinned context items" }),
        expect.objectContaining({ id: "components", status: "ready", command: "/components --json" }),
        expect.objectContaining({ id: "work", status: "active", command: "/tasks --json", detail: "1 background task active" }),
        expect.objectContaining({ id: "release", status: "proof", command: "/release checklist --json" }),
        expect.objectContaining({ id: "handoff", status: "proof", command: "/copy-context --json" })
      ],
      safety: {
        receiptOnly: true,
        commandsNotExecuted: true,
        localCommandsOnly: true
      }
    }));
    expect(parsed.home.firstRunGuide).toEqual(expect.objectContaining({
      protocol: "omega-chat-home-first-run-guide/v0",
      status: "ready",
      nextCommand: "/setup verify --json",
      headline: "setup is configured; verify local proof, terminal posture, and handoff before release",
      primaryPath: [
        "/instructions --json",
        "/onboarding --json",
        "/setup questions --json",
        "/setup bootstrap --write --yes --json",
        "/setup plan --answers .omega/setup.answers.json --json",
        "/setup apply --answers .omega/setup.answers.json --yes --json",
        "/setup check --json",
        "/setup verify --json",
        "/setup smoke --json",
        "/terminal-setup --json",
        "/copy-context --json"
      ],
      reviewGate: expect.objectContaining({
        dryRun: "/setup plan --answers .omega/setup.answers.json --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
        wizard: "/setup wizard",
        writesOnlyAfterReview: true
      }),
      proof: {
        commands: ["/setup check --json", "/setup verify --json", "/setup smoke --json", "/terminal-setup --json"],
        summary: "prove setup, sandbox, smoke posture, and terminal UX before release work"
      },
      handoff: {
        command: "/copy-context --json",
        delivery: "manual-paste",
        liveDelivery: "external-setup-required",
        backendDeliveryHidden: true
      },
      recovery: {
        inspectAnytime: ["/now --json", "/activity --json", "/queue --json"],
        restart: "/home",
        help: ["/quickstart", "/help setup", "/commands setup --json"]
      },
      safety: expect.objectContaining({
        receiptOnly: true,
        commandOnly: true,
        commandsNotExecuted: true,
        writesByDefault: false,
        confirmedWriteCommands: ["/setup bootstrap --write --yes --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup wizard"],
        liveNetwork: false,
        modelTurn: false
      })
    }));
    expect(parsed.home.firstRunGuide.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ order: 1, id: "project-instructions", status: "ready", command: "/instructions --json", writes: false }),
      expect.objectContaining({ order: 4, id: "bootstrap", command: "/setup bootstrap --write --yes --json", writes: true, requiresConfirmation: true }),
      expect.objectContaining({ order: 6, id: "apply-config", command: "/setup apply --answers .omega/setup.answers.json --yes --json", writes: true, requiresConfirmation: true }),
      expect.objectContaining({ order: 9, id: "manual-handoff", command: "/copy-context --json", status: "manual" })
    ]));
    expect(parsed.home.firstRunPath).toEqual(expect.objectContaining({
      protocol: "omega-chat-home-first-run-path/v0",
      status: "ready",
      next: "/now --json",
      steps: expect.arrayContaining([
        expect.objectContaining({ id: "project-instructions", status: "ready", command: "/instructions --json" }),
        expect.objectContaining({ id: "memory-transparency", status: "receipt-only", command: "/memory --json" }),
        expect.objectContaining({ id: "tools-mcp", status: "receipt-only", command: "/capabilities --json" }),
        expect.objectContaining({ id: "component-audit", status: "receipt-only", command: "/components --json" }),
        expect.objectContaining({ id: "messaging-handoff", status: "manual-handoff", command: "/copy-context --json" }),
        expect.objectContaining({ id: "release-readiness", status: "ready", command: "/release checklist --json" }),
        expect.objectContaining({ id: "actions", status: "ready", command: "/actions --json" })
      ]),
      deliveryBoundary: {
        defaultMessagingDelivery: "manual-paste",
        liveMessagingDelivery: "external-setup-required",
        backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup"
      },
      safety: expect.objectContaining({
        receiptOnly: true,
        commandsNotExecuted: true,
        liveNetwork: false,
        modelTurn: false
      })
    }));
    expect(parsed.home.onboardingPath).toEqual(expect.objectContaining({
      protocol: "omega-chat-home-onboarding-path/v0",
      status: "ready",
      next: "/setup verify --json",
      source: "CHAT_SETUP_COMMAND_REFERENCE",
      entrypoint: "/setup",
      aliases: ["/onboarding", "/onboard"],
      nextEntrypoints: ["/setup next --json", "/onboarding --json", "/onboard --json"],
      canonicalCommands: expect.objectContaining({
        next: "/setup next --json",
        questions: "/setup questions --json",
        bootstrap: "/setup bootstrap --json",
        plan: "/setup plan --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
        verify: "/setup verify --json",
        wizard: "/setup wizard"
      }),
      answerFile: ".omega/setup.answers.json",
      automation: expect.objectContaining({
        cockpit: "/now --json",
        start: "/setup next --json",
        inspect: "/setup questions --json",
        dryRun: "/setup plan --answers .omega/setup.answers.json --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
        verify: "/setup verify --json",
        smoke: "/setup smoke --json"
      }),
      proofCommands: expect.arrayContaining(["/setup next --json", "/onboarding --json", "/setup verify --json"]),
      routeInspectionCommands: expect.arrayContaining(["/setup next --json", "/onboarding --json", "/setup questions --json", "/setup verify --json"]),
      safeNextCommands: expect.arrayContaining(["/now --json", "/setup bootstrap --json", "/setup verify --json", "/setup smoke --json"])
    }));
    expect(parsed.home.onboardingPath.answerFileBootstrap).toEqual(expect.objectContaining({
      protocol: "omega-chat-setup-answer-file-bootstrap/v0",
      answerFile: ".omega/setup.answers.json",
      commands: expect.objectContaining({
        inspect: "/setup questions --json",
        dryRun: "/setup plan --answers .omega/setup.answers.json --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json"
      })
    }));
    expect(parsed.home.onboardingPath.stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ number: 1, id: "inspect", command: "/setup next --json", writes: false }),
      expect.objectContaining({ number: 5, id: "apply", command: "/setup apply --answers .omega/setup.answers.json --yes --json", writes: true, requiresConfirmation: true }),
      expect.objectContaining({ number: 7, id: "smoke", command: "/setup smoke --json", writes: false })
    ]));
    expect(parsed.home.onboardingPath.safety).toEqual({
      receiptOnly: true,
      commandsNotExecuted: true,
      writesByDefault: false,
      applyRequiresConfirmation: true,
      wizardWritesProjectConfig: true,
      startsServer: false,
      readsSecrets: false,
      liveNetworkByDefault: false,
      modelTurnByDefault: false
    });
    expect(parsed.home.messagingHandoff).toEqual(expect.objectContaining({
      protocol: "omega-chat-messaging-handoff-path/v0",
      status: "ready-local-handoff",
      delivery: "manual-paste",
      liveDelivery: "external-setup-required",
      primaryCommand: "/copy-context --json",
      handoffCommand: "/handoff --json",
      verifyCommands: ["/channels --json", "/notifications --json"],
      path: CHAT_MANUAL_HANDOFF_COMMANDS,
      fallback: { clipboardUnavailable: "use-fallback-text", command: "/copy-context --json" },
      safety: expect.objectContaining({
        commandsNotExecuted: true,
        startsOAuth: false,
        opensBrowser: false,
        liveNetwork: false,
        modelTurn: false
      })
    }));
    expect(parsed.home.shipPath).toEqual(expect.objectContaining({
      protocol: "omega-chat-home-ship-path/v0",
      status: "ready",
      next: "/release checklist --json",
      commands: ["/setup verify --json", "/now --json", "/components --json", "/framework --json", ...CHAT_MANUAL_HANDOFF_COMMANDS, "/release checklist --json", "/release --json", "/actions --json", "/context next --json", "/test [command]", "/diff --json"],
      proofCommands: ["/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json"],
      handoffCommands: CHAT_MANUAL_HANDOFF_COMMANDS
    }));
    expect(parsed.home.shipPath.safety).toEqual(expect.objectContaining({
      commandsNotExecuted: true,
      commandSafetyVariesByCommand: true
    }));
    expect(parsed.home.liveTerminalUx).toMatchObject({
      protocol: "omega-chat-live-terminal-ux/v0",
      sourceCommand: "/home --json",
      priorityStage: "chat-ux",
      status: "visible",
      loadingStates: ["waiting", "thinking", "tool", "composing", "retrying", "blocked"],
      queuePolicy: expect.objectContaining({
        commandOnlySlash: "drain-after-active-turn",
        promptText: "queue-next-turn",
        stopCancel: "abort-active-turn"
      }),
      recoveryCommands: ["/activity --json", "/now --json", "/queue --json", "/retry --json", "/stop", "/cancel"],
      failureRecoveryCommands: expect.arrayContaining(["/retry --json", "/status --json", "/activity --json", "/now --json"]),
      stopCommands: ["/stop", "/cancel"],
      visibleIn: ["/now", "/home", "/status", "/actions", "/activity"],
      safety: expect.objectContaining({ commandOnly: true, runsCommands: false, liveNetwork: false, modelTurn: false })
    });
    expect(parsed.home.priority).toEqual(expect.objectContaining({
      protocol: "omega-chat-home-release-v1-priority/v0",
      sourceCommand: "/dashboard --json",
      policy: "pm-ordered-release-v1-path",
      summary: "Use this order for release v1: first-run setup, live status, component audit, manual handoff, release readiness, actions.",
      next: homeReleaseV1NextCommands,
      stages: [
        expect.objectContaining({ order: 1, id: "first-run-setup", label: "First-run setup", ownerCommand: "/instructions --json" }),
        expect.objectContaining({ order: 2, id: "live-status", label: "Live status", ownerCommand: "/now --json" }),
        expect.objectContaining({ order: 3, id: "component-audit", label: "Component audit", ownerCommand: "/components --json" }),
	        expect.objectContaining({ order: 4, id: "manual-handoff", label: "Handoff", ownerCommand: "/copy-context --json" }),
        expect.objectContaining({ order: 5, id: "release-readiness", label: "Release readiness", ownerCommand: "/release checklist --json" }),
        expect.objectContaining({ order: 6, id: "actions", label: "Actions", ownerCommand: "/actions --json" })
      ],
      safety: expect.objectContaining({
        commandOnly: true,
        localChatLayerOnly: true,
        backendHeavyHiddenByDefault: true,
        runsCommands: false,
        liveNetwork: false,
        modelTurn: false
      })
    }));
    expect(parsed.home.lanes.map((lane) => lane.id)).toEqual([
      "onboarding",
      "now-status",
      "components",
      "connect",
      "release",
      "actions",
      "commands",
      "session",
      "receipts"
    ]);
    expect(parsed.home.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "onboarding", commands: CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS }),
      expect.objectContaining({ id: "now-status", commands: ["/now --json", "/status --json", "/activity --json"] }),
      expect.objectContaining({ id: "components", commands: CHAT_FRAMEWORK_ORGAN_COMMANDS }),
      expect.objectContaining({ id: "connect", commands: CHAT_MANUAL_HANDOFF_COMMANDS }),
      expect.objectContaining({ id: "release", commands: ["/release checklist --json", "/readiness --json", "/release evidence --json", "/release package --json"] }),
      expect.objectContaining({ id: "actions", commands: ["/actions --json", "/copy", "/last", "/now --json", "/context next --json", "/diff --json", "/test [command]", "/release checklist --json", "/handoff --json"] }),
      expect.objectContaining({ id: "commands", commands: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json"] }),
      expect.objectContaining({ id: "receipts", commands: ["/home --json", "/commands --json", "/setup verify --json", "/permissions --json", "/capabilities --json"] })
    ]));
    expect(parsed.home.lanes.map((lane) => lane.id)).not.toContain("cloud");
    expect(parsed.home.lanes.map((lane) => lane.id)).toContain("components");
    expect(parsed.home.lanes.flatMap((lane) => lane.commands)).toContain("/components --json");
    expect(parsed.home.lanes.flatMap((lane) => lane.commands)).toContain("/tools --json");
    expect(parsed.home.lanes.flatMap((lane) => lane.commands)).toContain("/mcp list --json");
    expect(parsed.home.lanes.flatMap((lane) => lane.commands)).toContain("/health --json");
    expect(parsed.home.frameworkOrgans).toEqual([
      expect.objectContaining({
        id: "memory",
        label: "Memory",
        status: "local-receipt",
        command: "/memory --json",
        commands: ["/memory --json", "/learned --json", "/why --json", "/audit <id> --json"],
        safety: expect.objectContaining({ commandOnly: true, liveNetworkByDefault: false, modelTurn: false })
      }),
      expect.objectContaining({
        id: "tools-mcp",
        label: "Tools/MCP",
        status: "local-receipt",
        command: "/capabilities --json",
        commands: ["/capabilities --json", "/tools --json", "/mcp list --json", "/resources --json", "/prompts --json"]
      }),
      expect.objectContaining({
        id: "realtime",
        status: "receipt-only-until-explicit-live",
        commands: ["/realtime --json", "/realtime list --json", "/activity --json", "/notifications --json"]
      }),
      expect.objectContaining({
        id: "society-tasks",
        commands: ["/agents --json", "/society --json", "/tasks --json", "/background researcher <task>"]
      }),
      expect.objectContaining({
        id: "permissions",
        commands: ["/permissions --json", "/sandbox --json", "/approve <command>", "/setup verify --json"]
      }),
      expect.objectContaining({
        id: "health",
        commands: ["/health --json", "/doctor --json", "/debug --json", "/status --json"]
      })
    ]);
    expect(parsed.home.organism).toEqual(expect.objectContaining({
      protocol: "omega-chat-organism-cockpit/v0",
      status: "active-distribution",
      nextCommand: "/task-tree --json",
      routeControl: {
        command: "/route elastic|auto|direct|organism|society",
        startOrganism: "/workflow organism",
        startElastic: "/workflow elastic",
        inspectLast: "/route last --json",
      },
      routeReadiness: {
        protocol: "omega-chat-organism-route-readiness/v0",
        status: "active-distribution",
        missing: [],
        nextProofCommand: "/task-tree --json",
        proofCommands: ["/task-tree --json", "/tasks --json", "/route last --json"],
        summary: "background distribution is active; inspect before starting another proof route",
      },
    }));
    expect(parsed.home.organism.lanes.map((lane) => lane.id)).toEqual([
      "background",
      "direct",
      "society",
      "elastic",
      "integration",
    ]);
    expect(parsed.home.organism.organs.map((organ) => organ.id)).toEqual([
      "workflow",
      "task-distribution",
      "society",
      "memory-context",
      "tools-mcp",
      "harness-proof",
      "framework-runtime",
      "component-audit",
      "realtime",
      "safety",
    ]);
    expect(parsed.home.organism.commandMap).toEqual(expect.objectContaining({
      distribute: ["/task-tree run <task> --route elastic", "/task-tree drive --route elastic", "/tasks --json", "/merge-task <id>"],
      society: ["/society --json", "/society-mode elastic", "/agents --json"],
      memoryAndTools: ["/memory --json", "/learned --json", "/capabilities --json", "/tools --json", "/mcp list --json"],
      proofAndRuntime: ["harness_status", "/framework --json", "/why --json"],
      componentAudit: ["/components --json", "/readiness --json", "/release matrix --json"],
      realtimeAndSafety: ["/realtime --json", "/permissions --json", "/sandbox --json"],
    }));
    expect(parsed.home.shortcuts.map((shortcut) => shortcut.key)).toEqual(["1", "0", "2", "4", "7", "5", "3", "6"]);
    expect(parsed.home.shortcuts).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "1", aliases: expect.arrayContaining(["instructions", "setup", "onboarding"]), command: "/instructions --json" }),
      expect.objectContaining({ key: "0", aliases: expect.arrayContaining(["now", "status", "today", "next-step"]), command: "/now --json" }),
      expect.objectContaining({ key: "2", aliases: expect.arrayContaining(["handoff", "share"]), command: "/copy-context --json" }),
      expect.objectContaining({ key: "4", aliases: expect.arrayContaining(["release", "readiness", "checklist"]), command: "/release checklist --json" }),
      expect.objectContaining({ key: "7", aliases: expect.arrayContaining(["actions", "shortcuts", "after-turn"]), command: "/actions --json" }),
      expect.objectContaining({ key: "5", aliases: expect.arrayContaining(["help", "?"]), command: "/quickstart" }),
      expect.objectContaining({ key: "3", aliases: expect.arrayContaining(["wizard", "guided"]), command: "/setup wizard" }),
      expect.objectContaining({ key: "6", aliases: expect.arrayContaining(["summary", "recap"]), command: "/summary --json" })
    ]));
    expect(parsed.home.shortcuts.find((shortcut) => shortcut.key === "2")?.aliases).not.toContain("slack");
    expect(parsed.home.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "session",
        commands: ["/status --json", "/sessions --json", "/recap --json", "/summary --json", "/handoff --json"]
      })
    ]));
    expect(buildChatHomeReceipt(HOME_STATE).next).toEqual(expect.arrayContaining([
      "/now --json",
      "/status --json",
      "/activity --json",
      ...CHAT_FRAMEWORK_ORGAN_COMMANDS,
      "/context next --json",
      "/instructions --json",
      "/onboarding --json",
      "/setup verify --json",
      "/actions --json",
      "/quickstart",
      "/commands --json",
      "/help <query>",
      "/copy-context --json",
      "/handoff --json",
      "/workflows --json",
      "/summary --json",
      "/release checklist --json",
      "/readiness --json"
    ]));
    expect(buildChatHomeReceipt(HOME_STATE).next).toContain("/release --json");
    expect(buildChatHomeReceipt(HOME_STATE).next).toContain("/components --json");
    expect(buildChatHomeReceipt(HOME_STATE).next).toContain("/tools --json");
    expect(buildChatHomeReceipt(HOME_STATE).next).toContain("/mcp list --json");
    expect(buildChatHomeReceipt(HOME_STATE).next).toContain("/health --json");
    expect(buildChatHomeReceipt(HOME_STATE).next).toContain("/capabilities --json");
    expect(parsed.home.safety).toMatchObject({
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      modelTurn: false,
      runsShell: false,
      readsSecrets: false,
      liveNetwork: false,
      writes: false
    });
  });

  it("includes latest workflow receipt evidence in the first-screen JSON cockpit", async () => {
    const out = capture();
    const command = createHomeSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getHome: () => ({ ...HOME_STATE, backgroundTasks: 0 }),
      getLastWorkflowReceipt: () => workflowReceipt(),
    });

    await command.run("/home --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      home: {
        organism: {
          status: string;
          nextCommand: string;
          laneEvidence: {
            fullLaneMix: boolean;
            backgroundEvidence: boolean;
            directEvidence: boolean;
            societyEvidence: boolean;
            elasticEvidence: boolean;
          };
        };
        workflow: {
          summary: string;
          inspect: string;
          control: string;
          last: { available: boolean; summary: readonly string[] };
        };
      };
    };
    expect(parsed.home.workflow).toMatchObject({
      summary: "organism: lanes full; control plane no; society evidence no",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true },
    });
    expect(parsed.home.workflow.last.summary).toEqual(expect.arrayContaining([
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes",
    ]));
    expect(parsed.home.organism).toEqual(expect.objectContaining({
      status: "workflow-evidence-partial",
      nextCommand: "/workflow elastic",
      laneEvidence: expect.objectContaining({
        fullLaneMix: true,
        backgroundEvidence: true,
        directEvidence: true,
        societyEvidence: true,
        elasticEvidence: false,
      }),
      routeReadiness: expect.objectContaining({
        status: "partial",
        missing: ["elastic"],
        nextProofCommand: "/workflow elastic",
      }),
    }));
  });

  it("renders a compact first-screen home in human mode", () => {
    // OT-FIX-TUI-1-d: the release flow, the release-readiness and component-audit lines and every maintainer command
    // print for OMEGA_MAINTAINER=1 only (maintainer-gate-views.test.ts covers the card without it).
    vi.stubEnv("OMEGA_MAINTAINER", "1");
    const text = formatChatHomeReceipt(buildChatHomeReceipt(HOME_STATE), false);

    expect(text).toContain("▌ omega");
    expect(text).toContain("What do you want to build?");
    expect(text).toContain("/init");
    expect(text).toContain("⏎ send");
    expect(text).toContain("command center:");
    expect(text).toContain("first-run setup -> live status -> component audit -> manual handoff -> release readiness -> actions");
    expect(text).toContain("framework organs:");
    expect(text).toContain("organism cockpit:");
    expect(text).toContain("active-distribution next=/task-tree --json");
    expect(text).toContain("route /route elastic|auto|direct|organism|society | start /workflow elastic | organism /workflow organism");
    expect(text).toContain("readiness active-distribution next=/task-tree --json missing=none");
    expect(text).toContain("lanes background:active | direct:ready | society:ready | elastic:ready | integration:ready");
    expect(text).toContain("organs workflow:/route last --json | task-distribution:/task-tree --json | society:/society --json | memory-context:/memory --json | tools-mcp:/capabilities --json | harness-proof:harness_status | framework-runtime:/framework --json | component-audit:/components --json");
    expect(text).toMatch(/\[1\] Instructions\s+\/instructions/);
    expect(text).toMatch(/\[0\] Now \/ status\s+\/now/);
    expect(text).toMatch(/\[2\] Handoff\s+\/copy-context/);
    expect(text).toMatch(/\[4\] Release readiness\s+\/release checklist/);
    expect(text).toMatch(/\[7\] Actions\s+\/actions/);
    expect(text).toMatch(/\[5\] Commands \/ help\s+\/quickstart/);
    expect(text).toContain("next:");
    expect(text).toContain("setup    ready   /setup verify");
    expect(text).toContain("live     /now | /status | /activity");
    expect(text).toContain("parts    ready   /components | /framework");
    expect(text).toContain(`handoff  optional ${CHAT_MANUAL_HANDOFF_COMMANDS.map(displayChatCommandForHuman).join(" | ")}`);
    expect(text).toContain("release  proof   /release checklist");
    expect(text).toContain("actions  ready   /actions");
    expect(text).toContain("context  ready   /context");
    expect(text).toContain("work     type a task directly | /ask <question> | /code <task> | /review [scope] | /add <path>");
    expect(text).toContain("help     /quickstart | /help <query>");
	    expect(text).toContain("first-run guide:");
	    expect(text).toContain("next command /setup verify - setup is configured; verify local proof, terminal posture, and handoff before release");
	    expect(text).toContain("one path     /instructions -> /onboarding -> /setup questions -> /setup bootstrap --write --yes -> /setup plan --answers .omega/setup.answers.json -> /setup apply --answers .omega/setup.answers.json --yes -> /setup check -> /setup verify -> /setup smoke -> /terminal-setup -> /copy-context");
	    expect(text).toContain("review gate  /setup plan --answers .omega/setup.answers.json before /setup apply --answers .omega/setup.answers.json --yes; /setup wizard asks interactively before writing");
	    expect(text).toContain("proof        /setup check | /setup verify | /setup smoke | /terminal-setup - prove setup, sandbox, smoke posture, and terminal UX before release work");
	    expect(text).toContain("recover      /now | /activity | /queue | /quickstart | /help setup | /commands setup --json");
	    expect(text).toContain("status:");
	    expect(text).toContain("provider echo | setup=configured | turns=2 | context=3 | tasks=1");
	    expect(text).toContain("live     loading waiting -> thinking -> tool -> composing -> retrying -> blocked");
	    expect(text).toContain("states queued -> running -> streaming -> retrying -> blocked -> recovery");
	    expect(text).toContain("activity transient visible | statusline persistent status=<queued|running|streaming|retrying|blocked> | queue chip persistent queue=<total>/<next-turn>next/<after-turn>cmd");
	    expect(text).toContain("priority first-run setup -> live status -> component audit -> manual handoff -> release readiness -> actions");
	    expect(text).toContain("queue command-only drains after turn; prompts queue next turn");
	    expect(text).toContain("recovery cards failed/interrupted; auto replay=false");
	    expect(text).toContain("transitions local-chat-loop-state deterministic | delivery backend/app hidden");
	    expect(text).toContain("recover /retry | /retry --json | /history --json | /last; preview /retry --json | run /retry");
    expect(text).toContain("handoff  manual-paste; live=external-setup-required; next=/copy-context");
    expect(text).toContain("commands:");
    expect(text).toContain(homeOnboardingCommandLine);
    expect(text).toContain("live       /now | /status | /activity");
    expect(text).toContain("Memory         local-receipt");
    expect(text).toContain("/memory | /learned | /why | /audit <id> --json");
    expect(text).toContain("Tools/MCP      local-receipt");
    expect(text).toContain("/capabilities | /tools | /mcp list | /resources | /prompts");
    expect(text).toContain("Realtime       receipt-only-until-explicit-live");
    expect(text).toContain("/realtime | /realtime list | /activity | /notifications");
    expect(text).toContain("Society/tasks  manual-or-local");
    expect(text).toContain("/agents | /society | /tasks | /background researcher <task>");
    expect(text).toContain("Permissions    local-receipt");
    expect(text).toContain("/permissions | /sandbox | /approve <command> | /setup verify");
    expect(text).toContain("Health         local-receipt");
    expect(text).toContain("/health | /doctor | /debug | /status");
    expect(text).toContain("parts      /components | /framework | /capabilities | /tools | /mcp list | /memory | /realtime | /society | /tasks | /permissions | /health");
    expect(text).toContain(homeHandoffCommandLine);
    expect(text).not.toContain("/connect messaging --json");
    expect(text).toContain("release    /release checklist | /readiness | /release evidence | /release package");
    expect(text).toContain("actions    /actions | /copy | /last | /now | /context next | /diff | /test [command] | /release checklist | /handoff");
    expect(text).toContain("work       type a task directly | /ask <question> | /code <task> | /review [scope] | /add <path>");
    expect(text).toContain("help       /home -> /now -> /quickstart -> /commands -> /help <query> -> /actions");
    expect(text).toContain("receipt-only:");
    expect(text).toContain("detail     /home --json | /commands --json | /commands --all");
    expect(text).toContain("backend    tool/provider delivery stays hidden until an explicit receipt or provider setup asks for it");
    expect(text).not.toContain("Cloud    /platforms --status workflow-equivalent-available --json");
    expect(text).not.toContain("/ultraplan");
    expect(text).not.toContain("onboarding:");
    expect(text).not.toContain("    actions:");
    expect(text).not.toContain("lanes:");
    expect(text).not.toContain("01 Inspect setup");
    expect(text).not.toContain("Session  /status --json");
    expect(text).not.toContain("Release  /release --json");
    expect(text).toContain("Tools/MCP");
    expect(text).toContain("Memory/transparency");
    expect(text).not.toContain("Required components");
    expect(text).toContain("Component audit");
    expect(text).toContain("/tools");
    expect(text).toContain("/mcp list");
    expect(text).toContain("receipt  no model turn | no shell | no network | no writes | no secret reads");
  });

  it("promotes workflow preflight blockers in first-screen human status", () => {
    const receipt = workflowReceipt({
      execution: {
        ...workflowReceipt().execution,
        taskTree: {
          ...workflowReceipt().execution.taskTree,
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
    const text = formatChatHomeReceipt(buildChatHomeReceipt(HOME_STATE, "/home", receipt), false);

    expect(text).toContain(
      "workflow needs setup: next action Do not claim full Omega organism integration until these status organs are visible: framework_status. | inspect=/route last --json",
    );
    expect(text).toContain("organism cockpit:");
    expect(text).toContain("active-distribution next=/task-tree --json");
    expect(text).toContain("workflow needs setup: next action Do not claim full Omega organism integration");
    expect(text).not.toContain("workflow organism:");
  });

  it("keeps onboarding next actions visible when setup is incomplete", () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-d: the priority, parts and release lines are maintainer lines.
    const text = formatChatHomeReceipt(buildChatHomeReceipt({
      ...HOME_STATE,
      setupConfigured: false
    }), false);

    expect(text).toContain("first time here?");
    expect(text).toContain("What do you want to build?");
    expect(text).toContain("first-run guide:");
    expect(text).toContain("next command /instructions - use one first-run path before model work, app delivery, or release proof");
    expect(text).toContain("safety       no writes by default | no shell | no network | no secret reads | no model turn");
    expect(text).toContain("priority first-run setup -> live status -> component audit -> manual handoff -> release readiness -> actions");
    expect(text).toContain("next:");
    expect(text).toContain("setup    next    /instructions");
    expect(text).toContain("live     /now | /status | /activity");
    expect(text).toContain("parts    ready   /components | /framework");
    expect(text).toContain(`handoff  optional ${CHAT_MANUAL_HANDOFF_COMMANDS.map(displayChatCommandForHuman).join(" | ")}`);
    expect(text).toContain("release  blocked /instructions");
    expect(text).toContain("actions  ready   /actions");
    expect(text).toContain("work     type a task directly | /ask <question> | /code <task> | /review [scope] | /add <path>");
    expect(text).toContain("provider echo | setup=not-configured | turns=2 | context=3 | tasks=1");
    expect(text).toContain(homeOnboardingCommandLine);
    expect(text).toContain("framework organs:");
    expect(text).toContain("Memory         local-receipt");
    expect(text).toContain("Tools/MCP      local-receipt");
    expect(text).toContain("Realtime       receipt-only-until-explicit-live");
    expect(text).toContain("Society/tasks  manual-or-local");
    expect(text).toContain("receipt-only:");
    expect(text).not.toContain("onboarding:");
    expect(text).not.toContain("path     /setup wizard");
    expect(text).toContain("Tools/MCP");
    expect(text).toContain("/tools");
    expect(text).toContain("/mcp list");
  });

  it("renders the TUI's /home without line-mode welcome chrome or internal cockpit sections (f0010)", async () => {
    // f0010 flow-returning-user-home / flow-first-look: in the TUI, /home printed the line-mode welcome
    // ('What do you want to build?', the ▸ menu, 'first time here?') and the organism cockpit. The TUI
    // has its own welcome and HUD, so its /home is the command center alone.
    const out = capture();
    const command = createHomeSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      surface: "tui",
      getHome: () => HOME_STATE
    });

    await command.run("/home", undefined as never);

    const text = out.text();
    for (const chrome of ["▌ omega", "Your terminal agent for", "What do you want to build?", "▸ ", "⏎ send", "first time here?", "resume later with /resume"]) {
      expect(text, chrome).not.toContain(chrome);
    }
    for (const internal of ["organism cockpit:", "framework organs:", "first-run guide:", "loading waiting -> thinking"]) {
      expect(text, internal).not.toContain(internal);
    }
    expect(text).toContain("command center:");
    expect(text).toMatch(/\[1\] Instructions\s+\/instructions/);
    expect(text).toContain("live     /now | /status | /activity");
    expect(text).toContain("provider echo | setup=configured | turns=2 | context=3 | tasks=1");
    expect(text).toContain("/home --json");
    expect(text.trim().split("\n").length).toBeLessThanOrEqual(30);

    // Line mode keeps its welcome, and --json is the same full receipt on both surfaces.
    const line = capture();
    await createHomeSlashCommand({ io: { stdout: line.stdout }, json: false, getHome: () => HOME_STATE }).run("/home", undefined as never);
    expect(line.text()).toContain("What do you want to build?");
    const tuiJson = capture();
    await createHomeSlashCommand({ io: { stdout: tuiJson.stdout }, json: false, surface: "tui", getHome: () => HOME_STATE }).run("/home --json", undefined as never);
    expect((JSON.parse(tuiJson.text()) as { home: { organism: unknown } }).home.organism).toBeDefined();
  });

  it("rejects unexpected args without running anything", async () => {
    const out = capture();
    const command = createHomeSlashCommand({
      io: { stdout: out.stdout },
      json: true,
      getHome: () => HOME_STATE
    });

    await command.run("/home now --json", undefined as never);

    expect(JSON.parse(out.text()) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/home",
        reason: "unexpected-arguments",
        args: "now --json",
        valid: ["--json"]
      })
    });
  });
});
