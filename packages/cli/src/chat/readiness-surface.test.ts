import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { displayChatCommandForHuman } from "./command-center.js";
import { buildChatM1ComponentReleaseManifest } from "./component-release.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS,
  CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS,
  CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
  CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS
} from "./m1-acceptance-verification.js";
import {
  buildM1Readiness,
  createComponentRoutesSlashCommand,
  createM1BlockersSlashCommand,
  createM1ProgressSlashCommand,
  createM1ReleaseNotesSlashCommand,
  createM1ReleaseSlashCommand,
  createReadinessSlashCommand,
  createTodosSlashCommand,
  type ChatM1ReleasePackageProofArtifactInspectionReceipt,
  type ChatM1ReleaseRunArtifactInspectionReceipt
} from "./readiness-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const MODEL_BACKED_RECEIPT_PROTOCOLS = [
  "omega-chat-background-lane/v0",
  "omega-chat-delegate/v0",
  "omega-chat-task-tree-operator-drive/v0",
  "omega-chat-task-tree-operator-run/v0"
] as const;

const SETUP_PROOF_COMMANDS = [
  "/setup next --json",
  "/onboarding --json",
  "/onboard --json",
  "/setup progress --json",
  "/setup questions --json",
  "/setup plan --json",
  "/setup bootstrap --json",
  "/setup plan --answers .omega/setup.answers.json --json",
  "/setup apply --answers .omega/setup.answers.json --yes --json",
  "/setup check --json",
  "/setup verify --json",
  "/setup smoke --json",
  "/setup wizard"
] as const;

const SETUP_PROOF_EVIDENCE_COMMANDS = [
  ...SETUP_PROOF_COMMANDS,
  "/setup plan --answers <answers.json> --json",
  "/setup apply --answers <answers.json> --yes --json"
] as const;

const SETUP_PROOF_EXPECTED_EVIDENCE = [
  "omega-chat-setup-next/v0 exposes canonical setup triage and onboarding aliases",
  "omega-chat-setup-progress/v0 reports required setup gates and exact next commands",
  "omega-chat-setup-questions/v0 exposes the no-secret answer schema/template",
  "omega-chat-setup-plan/v0 previews non-secret config without writing",
  "omega-chat-setup-bootstrap/v0 names the answer-file template and commands",
  "interactive /setup wizard is visible as the non-JSON remediation path",
  "omega-chat-setup-bootstrap/v0 answer-file receipt plus redacted/no-secret dry-run preview",
  "omega-chat-setup-apply/v0 apply receipt with explicit --yes confirmation",
  "setup verification reports project chat config can be parsed"
] as const;

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "component integration work",
      signalCount: 3,
      signals: ["components", "society", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-components",
        ok: false,
        fullCapabilityVisible: true,
        taskTreeCoreReady: true,
        statusOrgansReady: false,
        threeLaneToolsReady: true,
        missingStatusOrgans: ["component_status"],
        nextActions: ["Call component_status before claiming component integration is complete."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "drive_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 4,
          lanes: ["researcher", "coder", "direct", "society"],
          researcherLaneCount: 1,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 2,
          fullOrganismLaneMix: true
        }
      }
    }
  };
}

const RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS = [
  "/release --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  "/readiness --json",
  "/components --json",
  "/framework --json",
  "/progress --json",
  "/blockers --json",
  "/workflow m1 --json",
  "/copy-context --json",
  "/handoff --json",
  "/sessions --json"
] as const;

const RELEASE_HANDOFF_PACKAGE_COMMANDS = CHAT_MANUAL_HANDOFF_COMMANDS;
const RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS = [
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  ...RELEASE_HANDOFF_PACKAGE_COMMANDS
] as const;
const RELEASE_PACKAGE_HANDOFF_PROOF_COMMANDS = ["/release package --json", ...RELEASE_HANDOFF_PACKAGE_COMMANDS] as const;
const RELEASE_HANDOFF_PACKAGE_RECORD_KEYS = ["releasePackage", "copy", "handoff", "sessions", "channels", "notifications"] as const;
const RELEASE_HANDOFF_PACKAGE_COMMANDS_GRAMMAR = `${RELEASE_HANDOFF_PACKAGE_COMMANDS.slice(0, -1).join(", ")}, and ${RELEASE_HANDOFF_PACKAGE_COMMANDS[RELEASE_HANDOFF_PACKAGE_COMMANDS.length - 1]}`;
const RELEASE_BRIDGE_COVERAGE = {
  protocol: "omega-chat-m1-route-bridge-coverage/v0",
  status: "complete",
  expected: 21,
  present: 21,
  missing: 0,
  missingCommands: []
} as const;

const SETUP_COMPLETED_AT = "2026-06-20T00:00:00.000Z";
const COMPLETED_SETUP_POLICY = { completedAt: SETUP_COMPLETED_AT } as const;

const M1_R0_RELEASE_COMPONENT_IDS = [
  "setup-onboarding",
  "command-orientation",
  "context-workflow",
  "tools-mcp-apps",
  "memory-learning",
  "realtime-notifications",
  "society-team",
  "safety-health",
  "session-handoff"
] as const;

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

describe("readiness surface", () => {
  it("builds a command-only M-1 readiness receipt with next actions", () => {
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: false,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 0,
      historyMessages: 0,
      userTurns: 0,
      backgroundTasks: { running: 0, done: 0, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false
    });

    expect(readiness.protocol).toBe("omega-chat-m1-readiness/v0");
    expect(readiness.modelTurn).toBe(false);
    expect(readiness.ok).toBe(false);
    expect(readiness.safety).toMatchObject({
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    });
    expect(readiness.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "setup", status: "needs-action", command: "/setup next --json" }),
      expect.objectContaining({ id: "workflow", status: "ready", command: "/workflow context-diff --json" }),
      expect.objectContaining({ id: "model-provider", status: "ready", command: "/models --json" }),
      expect.objectContaining({ id: "tools-capabilities", status: "ready", command: "/capabilities --json" }),
      expect.objectContaining({ id: "memory-learning", status: "ready", command: "/memory --json" }),
      expect.objectContaining({ id: "realtime", status: "ready", command: "/realtime --json" }),
      expect.objectContaining({ id: "handoff", status: "needs-action", command: "/handoff --json" })
    ]));
    expect(readiness.components).toMatchObject({
      setup: {
        configured: false,
        sandboxRootCount: 0,
        verification: []
      },
      memory: {
        learningEnabled: true,
        transparencyCommands: expect.arrayContaining(["/memory --json", "/learned --json"])
      },
      tools: {
        total: 4,
        mcp: 1,
        configuredMcpServers: 1
      },
      realtime: {
        command: "/realtime --json",
        liveProbeRequiresExplicitFlag: true,
        startsServer: false
      },
      team: {
        backgroundTasks: { running: 0, done: 0, failed: 0, stale: 0 }
      }
    });
    expect(readiness.components.tools.inspectCommands).toEqual(expect.arrayContaining([
      "/capabilities --json",
      "/tools --json",
      ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS
    ]));
    expect(CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS.every((command) => {
      return !/\s--(?:live|probe)(?:\s|$)/.test(command);
    })).toBe(true);
    expect(readiness.acceptanceRun).toMatchObject({
      protocol: "omega-chat-m1-acceptance-run/v0",
      receiptOnly: true,
      modelTurn: false,
      completionCommand: "/handoff --json",
      safety: {
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(readiness.acceptanceRun.preflight).toEqual({
      status: "needs-action",
      ready: 1,
      needsAction: 4,
      available: 1,
      total: 6,
      next: [
        "/setup status --json",
        "/setup next --json",
        "/setup bootstrap --write --yes --json",
        "/context next --json",
        "/map --json",
        "/handoff next --json",
      ]
    });
    expect(readiness.acceptanceRun.commandQueue).toEqual({
      mode: "blockers",
      commands: [
        "/setup status --json",
        "/setup next --json",
        "/setup bootstrap --write --yes --json",
        "/context next --json",
        "/map --json",
        "/handoff next --json",
      ],
      note: "Resolve these blocker commands before running the full M-1 acceptance runbook."
    });
    expect(readiness.completion).toEqual({
      protocol: "omega-chat-m1-completion/v0",
      requiredChecks: {
        ready: 7,
        total: 10,
        remaining: 3,
        percent: 70
      },
      acceptance: {
        ready: 1,
        available: 1,
        readyOrAvailable: 2,
        needsAction: 4,
        total: 6,
        remaining: 4,
        percent: 33
      },
      blockers: {
        checks: ["setup", "context", "handoff"],
        acceptanceSteps: ["setup-dry-run-apply", "inspect-organs", "first-coding-task", "handoff"]
      },
      next: [
        "/setup next --json",
        "/setup bootstrap --write --yes --json",
        "/context next --json",
        "/map --json",
        "/handoff next --json",
        "/workflow context-diff --json",
      ],
      summary: "3 required checks left before M-1 acceptance."
    });
    expect(readiness.routeCoverage).toMatchObject({
      protocol: "omega-chat-m1-route-coverage/v0",
      status: "needs-action",
      wiringStatus: "wired",
      sessionStatus: "needs-action",
      coverage: {
        wired: 9,
        total: 9,
        ready: 5,
        available: 1,
        needsAction: 3
      },
      wiring: {
        wired: 9,
        missing: 0,
        total: 9,
        allWired: true
      },
      sessionReadiness: {
        ready: 5,
        available: 1,
        needsAction: 3,
        blockers: ["setup-onboarding", "context-workflow", "session-handoff"]
      },
      bridgeCoverage: {
        protocol: "omega-chat-m1-route-bridge-coverage/v0",
        status: "complete",
        expected: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        present: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        missing: 0,
        expectedCommands: [...CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS],
        missingCommands: [],
        safety: {
          auditOnly: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      safety: {
        auditOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      },
      next: [
        "/setup status --json",
        "/setup next --json",
        "/context --json",
        "/context next --json",
        "/status --json",
        "/sessions --json"
      ]
    });
    expect(readiness.routeCoverage.releaseManifest.localWiringAudit).toMatchObject({
      protocol: "omega-chat-m1-local-component-wiring-audit/v0",
      status: "ready",
      requiredAreas: 10,
      wired: 10,
      needsAction: 0,
      areas: expect.arrayContaining([
        expect.objectContaining({
          id: "setup-onboarding",
          status: "wired",
          localModules: expect.arrayContaining(["packages/cli/src/chat/setup-surface.ts"])
        }),
        expect.objectContaining({
          id: "memory-transparency",
          status: "wired",
          localModules: expect.arrayContaining(["packages/cli/src/chat/memory-transparency-surface.ts"])
        }),
        expect.objectContaining({
          id: "society-team-subagents",
          status: "wired",
          localModules: expect.arrayContaining(["packages/cli/src/chat/subagents.ts"])
        }),
        expect.objectContaining({
          id: "tools-mcp",
          status: "wired",
          commands: expect.arrayContaining(["/capabilities --json", "/mcp list --json"])
        }),
	        expect.objectContaining({
	          id: "realtime-status",
	          status: "wired",
	          localModules: expect.arrayContaining(["packages/cli/src/chat/realtime-status.ts"]),
	          commands: expect.arrayContaining(["/realtime --json", "/realtime list --json", "/notifications --json", "/channels --json"])
	        }),
        expect.objectContaining({
          id: "permissions-safety",
          status: "wired",
          commands: expect.arrayContaining(["/permissions --json", "/sandbox --json"])
        }),
        expect.objectContaining({
          id: "tasks-background-lanes",
          status: "wired",
          localModules: expect.arrayContaining(["packages/cli/src/chat/background-lane-surface.ts"])
        }),
        expect.objectContaining({
          id: "active-turn-queue-status",
          status: "wired",
          localModules: expect.arrayContaining([
            "packages/cli/src/chat/active-turn-command-queue.ts",
            "packages/cli/src/chat/queue-surface.ts",
            "packages/cli/src/chat/status-surface.ts"
          ])
        })
      ]),
      backendBoundaries: expect.arrayContaining([
        expect.objectContaining({
          id: "messaging-app-delivery",
          status: "receipt-only",
          defaultSurface: "hidden",
          commands: []
        }),
        expect.objectContaining({
          id: "cloud-backend-orchestration",
          status: "not-available",
          defaultSurface: "hidden",
          commands: []
        }),
        expect.objectContaining({
          id: "hosted-workflow-automation",
          status: "not-available",
          defaultSurface: "hidden",
          commands: []
        })
      ])
    });
    const backendBoundarySurfaces: string[] = readiness.routeCoverage.releaseManifest.localWiringAudit.backendBoundaries.map((boundary) => {
      return boundary.defaultSurface;
    });
    expect(backendBoundarySurfaces).not.toContain("shown");
    expect(readiness.slashCommandCoverage).toMatchObject({
      protocol: "omega-chat-m1-slash-command-coverage/v0",
      source: "readiness.routeCoverage.releaseManifest",
      releaseRequirement: "REL2 every slash command tested",
      status: "ready",
      modelBackedReceiptValidation: {
        protocol: "omega-chat-slash-command-execution-coverage/v0",
        releaseGate: "REL2-slash-command-execution",
        sourceCommand: "/commands --all --json",
        status: "ready",
        protocols: expect.arrayContaining([...MODEL_BACKED_RECEIPT_PROTOCOLS]),
        requiredProtocols: [...MODEL_BACKED_RECEIPT_PROTOCOLS],
        missingProtocols: []
      },
      commandRegistration: {
        status: "ready",
        expected: readiness.routeCoverage.releaseManifest.commandRegistrationProof.expected,
        registered: readiness.routeCoverage.releaseManifest.commandRegistrationProof.expected,
        missing: 0,
        missingCommands: []
      },
      focusedTests: {
        status: "ready",
        totalComponents: readiness.routeCoverage.releaseManifest.focusedTestProof.totalComponents,
        readyComponents: readiness.routeCoverage.releaseManifest.focusedTestProof.totalComponents,
        needsActionComponents: 0
      },
      coverage: {
        registrationReady: true,
        testsReady: true,
        receiptValidationReady: true,
        releaseReady: true
      },
      next: ["/release run --json", "/release checklist --json", "/components --json"],
      safety: {
        receiptOnly: true,
        commandOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(readiness.slashCommandCoverage.modelBackedReceiptValidation.commands).toBeGreaterThan(4);
    expect(readiness.slashCommandCoverage.modelBackedReceiptValidation.scenarios).toBeGreaterThan(5);
    expect(readiness.routeCoverage.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "setup-onboarding",
        status: "needs-action",
        inspectionCommands: expect.arrayContaining(["/setup next --json", "/onboarding --json", "/onboard --json", "/setup progress --json", "/setup questions --json", "/setup plan --json", "/setup bootstrap --json", "/setup verify --json", "/setup smoke --json", "/models --json", "/progress --json", "/blockers --json"]),
        workflowCommands: expect.arrayContaining([
          "/setup bootstrap --write --yes --json",
          "/setup plan --answers .omega/setup.answers.json --json"
        ]),
        workflowCommandPolicy: expect.objectContaining({
          mode: "literal-only",
          parameterizedCommands: [],
          runsCommands: false
        })
      }),
      expect.objectContaining({
        id: "tools-mcp-apps",
        status: "ready",
        inspectionCommands: expect.arrayContaining([
          "/capabilities --json",
          "/tools --json",
          ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
          "/autonomy --json"
        ]),
        evidence: expect.arrayContaining([
          `defaultInspection=${CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS.join("|")}`,
          "liveProbe=explicit-only"
        ])
      }),
      expect.objectContaining({
        id: "memory-learning",
        inspectionCommands: expect.arrayContaining([
          "/memory --json",
          "/memory search chat --json",
          "/memory conflicts --json",
          "/memory conflict policy --json"
        ])
      }),
      expect.objectContaining({
        id: "realtime-notifications",
        inspectionCommands: expect.arrayContaining(["/realtime --json", "/realtime list --json", "/framework --json"])
      }),
      expect.objectContaining({
        id: "safety-health",
        inspectionCommands: expect.arrayContaining([
          "/permissions --json",
          ...CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS.filter((command) => command.startsWith("/permissions "))
        ])
      }),
      expect.objectContaining({
        id: "society-team",
        status: "available",
        inspectionCommands: expect.arrayContaining([
          "/agents --json",
          "/society --json",
          ...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS
        ]),
        workflowCommands: expect.arrayContaining(["/background researcher <task>", "/cancel-task <id>", "/merge-task <id>"]),
        workflowCommandPolicy: expect.objectContaining({
          mode: "parameterized-only",
          parameterTokens: expect.arrayContaining(["<task>", "<id>"])
        })
      })
    ]));
    expect(readiness.acceptanceRun.placeholders).toEqual(expect.arrayContaining([
      expect.objectContaining({
        token: "<answers.json>",
        sourceCommands: expect.arrayContaining(["/setup bootstrap --write --yes --json", "/setup bootstrap --json", "/setup questions --json"])
      }),
      expect.objectContaining({
        token: "<file>",
        sourceCommands: expect.arrayContaining(["/map --json"])
      }),
      expect.objectContaining({
        token: "<id>",
        sourceCommands: expect.arrayContaining(["/tasks --json"])
      })
    ]));
    expect(readiness.acceptanceRun.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "setup-dry-run-apply",
        status: "not-run",
        preflightStatus: "needs-action",
        checkRefs: ["setup"],
        commands: expect.arrayContaining([
          "/setup bootstrap --write --yes --json",
          "/setup plan --answers <answers.json> --json",
          "/setup apply --answers <answers.json> --yes --json",
          "/setup check --json",
          "/setup verify --json"
        ]),
        verification: {
          evidenceCommands: expect.arrayContaining([...SETUP_PROOF_EVIDENCE_COMMANDS]),
          expectedEvidence: expect.arrayContaining([...SETUP_PROOF_EXPECTED_EVIDENCE]),
          passCriteria: expect.arrayContaining([
            "dry-run succeeds before apply",
            "apply receipt writes only non-secret project config"
          ])
        },
        next: expect.arrayContaining(["/setup next --json", "/setup bootstrap --write --yes --json"])
      }),
      expect.objectContaining({
        id: "start-orient",
        preflightStatus: "ready",
        checkRefs: ["command-orientation", "model-provider"],
        next: expect.arrayContaining(["omega chat", "/help --cheatsheet", "/models --json"])
      }),
      expect.objectContaining({
        id: "inspect-organs",
        preflightStatus: "needs-action",
        checkRefs: expect.arrayContaining(["setup", "model-provider", "context", "workflow"]),
        commands: expect.arrayContaining([
          "/models --json",
          "/capabilities --json",
          ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
          "/realtime --json",
          "/workflow context-diff --json"
        ]),
        verification: expect.objectContaining({
          evidenceCommands: expect.arrayContaining([...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS]),
          expectedEvidence: expect.arrayContaining([
            "tool/MCP/platform inspection receipts for /platforms, /platforms --parity, /mcp, /mcp list, /resources, /prompts, /prompts registry, /apps, /plugins, /skills, /hooks, and /ide default to command-only/no-live-probe evidence"
          ]),
          passCriteria: expect.arrayContaining([
            "default tool/MCP/platform inspection does not live-probe; MCP resource/prompt reads require explicit --live or --probe"
          ])
        }),
        next: expect.arrayContaining(["/setup next --json", "/context next --json"])
      }),
      expect.objectContaining({
        id: "first-coding-task",
        preflightStatus: "needs-action",
        checkRefs: ["context", "workflow"],
        next: expect.arrayContaining(["/context next --json", "/map --json"])
      }),
      expect.objectContaining({
        id: "safe-team-lane",
        preflightStatus: "available",
        checkRefs: ["team"],
        commands: expect.arrayContaining(["/agents --json", "/society --json", "/background researcher <task>", "/cancel-task <id> --json", "/merge-task <id>"])
      }),
      expect.objectContaining({
        id: "handoff",
        preflightStatus: "needs-action",
        checkRefs: ["handoff"],
        commands: ["/handoff next --json", "/recap --json", "/summary --json", "/copy-context --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/handoff --json", "/sessions --json"],
        verification: {
          evidenceCommands: expect.arrayContaining(["/copy-context --json", "/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/handoff --json", "/sessions --json"]),
          expectedEvidence: expect.arrayContaining([
            "omega-chat-copy/v0 includes context source and fallback text when clipboard is unavailable",
            "omega-chat-m1-release/v0 embeds omega-chat-m1-release-verification/v0 proof block",
            "omega-chat-m1-release-run/v0 persists an omega-chat-m1-release-run-artifact/v0 workspace artifact",
            "omega-chat-m1-release-run-artifact-inspection/v0 inspects persisted release-run artifacts without raw child output",
            "omega-chat-m1-release-package/v0 reports release package status over release gates, persisted evidence, candidate status, and handoff package commands",
            "omega-chat-m1-release-package-proof/v0 executes the final package proof after the read-only package verdict",
            "omega-chat-m1-release-package-proof-artifact-inspection/v0 inspects persisted package-proof evidence without rerunning package commands",
            `omega-chat-m1-release-handoff-package/v0 at release.handoffPackage lists first-release packageCommands: ${RELEASE_HANDOFF_PACKAGE_COMMANDS.join(", ")}`,
            "omega-chat-handoff/v0 includes resume command and M-1 acceptance guide metadata"
          ]),
          passCriteria: expect.arrayContaining([
            "handoff includes enough context for another engineer to resume",
            "release verification proof block carries evidence, expected evidence, pass criteria, command queue, and receipt-only safety",
            "release run persists a deterministic artifact and release evidence inspects it without rerunning commands",
            "release package verdict is available after persisted run evidence and before final handoff packaging",
            `release.handoffPackage names ${RELEASE_HANDOFF_PACKAGE_COMMANDS_GRAMMAR} as first-release acceptance proof commands`,
            "handoff commands do not read secrets or start a model turn"
          ])
        },
        next: expect.arrayContaining(["/handoff next --json", "/workflow context-diff --json"])
      })
    ]));
    expect(readiness.next).toEqual(expect.arrayContaining(["/setup next --json", "/context next --json", "/handoff next --json"]));
  });

  it("fails closed when a component release group advertises backend-only commands as local wiring", () => {
    const manifest = buildChatM1ComponentReleaseManifest([
      {
        id: "tools-mcp-apps",
        label: "Tools and hosted promises",
        status: "ready",
        wired: true,
        inspectionCommands: ["/cloud fix ci --json"],
        workflowCommands: ["/install-slack-app --json"]
      }
    ]);

    expect(manifest.status).toBe("needs-action");
    expect(manifest.commandRegistrationProof).toMatchObject({
      status: "needs-action",
      source: "static-release-catalog",
      registered: 0,
      missing: 2,
      missingCommands: ["/cloud fix ci --json", "/install-slack-app --json"]
    });
    expect(manifest.components[0]?.commandRegistrationProof.commands).toEqual([
      { command: "/cloud fix ci --json", token: "/cloud", status: "missing" },
      { command: "/install-slack-app --json", token: "/install-slack-app", status: "missing" }
    ]);
    expect(manifest.localWiringAudit.backendBoundaries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "cloud-backend-orchestration",
        status: "not-available",
        defaultSurface: "hidden",
        localFallback: expect.arrayContaining(["/tasks --json", "/release checklist --json"])
      }),
      expect.objectContaining({
        id: "messaging-app-delivery",
        status: "receipt-only",
        defaultSurface: "hidden",
        commands: [],
        localFallback: expect.arrayContaining(["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"])
      })
    ]));
    expect(manifest.localWiringAudit.areas.find((area) => area.id === "realtime-status")?.commands).not.toContain("/connect messaging --json");
    expect(manifest.localWiringAudit.backendBoundaries.find((boundary) => boundary.id === "messaging-app-delivery")?.localFallback).not.toContain("/connect messaging --json");
  });

  it("does not count partial setup config as complete without setup.completedAt", () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-readiness-setup-"));
    const configDir = path.join(workspace, ".omega");
    const configFile = path.join(configDir, "chat.config.json");
    mkdirSync(configDir, { recursive: true });

    try {
      writeFileSync(configFile, `${JSON.stringify({
        setup: {
          mcpPolicy: "configured"
        }
      }, null, 2)}\n`);

      const partial = buildM1Readiness({
        workspaceRoot: workspace,
        projectId: "project",
        sessionId: "session-a",
        model: "fixture",
        providerId: "fixture-provider",
        setupConfigured: true,
        toolCount: 4,
        mcpToolCount: 1,
        mcpConfigured: 1,
        pinnedContextCount: 1,
        historyMessages: 1,
        userTurns: 1,
        backgroundTasks: { running: 0, done: 0, failed: 0, stale: 0 },
        healthStatus: "ok",
        learningEnabled: true,
        preactionDeny: false,
        setupPolicy: {
          mcpPolicy: "configured"
        }
      });

      expect(partial.ok).toBe(false);
      expect(partial.components.setup).toMatchObject({
        configured: false,
        mcpPolicy: "configured"
      });
      expect(partial.components.setup.completedAt).toBeUndefined();
      expect(partial.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "setup",
          status: "needs-action",
          evidence: "project setup config is incomplete; missing setup.completedAt"
        })
      ]));
      expect(partial.completion.blockers.checks).toContain("setup");

      writeFileSync(configFile, `${JSON.stringify({
        setup: {
          completedAt: SETUP_COMPLETED_AT,
          mcpPolicy: "configured"
        }
      }, null, 2)}\n`);

      const completed = buildM1Readiness({
        workspaceRoot: workspace,
        projectId: "project",
        sessionId: "session-a",
        model: "fixture",
        providerId: "fixture-provider",
        setupConfigured: true,
        toolCount: 4,
        mcpToolCount: 1,
        mcpConfigured: 1,
        pinnedContextCount: 1,
        historyMessages: 1,
        userTurns: 1,
        backgroundTasks: { running: 0, done: 0, failed: 0, stale: 0 },
        healthStatus: "ok",
        learningEnabled: true,
        preactionDeny: false,
        setupPolicy: {
          mcpPolicy: "configured"
        }
      });

      expect(completed.ok).toBe(true);
      expect(completed.components.setup).toMatchObject({
        configured: true,
        completedAt: SETUP_COMPLETED_AT,
        mcpPolicy: "configured"
      });
      expect(completed.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "setup",
          status: "ready",
          evidence: `project setup completed at ${SETUP_COMPLETED_AT}`
        })
      ]));
      expect(completed.completion.blockers.checks).not.toContain("setup");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("treats command-only context and completed background artifacts as handoff-ready evidence", () => {
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: true,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 1,
      historyMessages: 0,
      userTurns: 0,
      backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false,
      setupPolicy: COMPLETED_SETUP_POLICY
    });

    expect(readiness.ok).toBe(true);
    expect(readiness.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "handoff",
        status: "ready",
        evidence: "0 user turn(s), 0 message(s), 1 pinned context item(s), 1 completed background task(s)",
        next: ["/handoff next --json", "/copy-context --json", "/handoff --json", "/sessions --json"]
      })
    ]));
    expect(readiness.acceptanceRun.preflight).toMatchObject({
      status: "ready",
      ready: 5,
      available: 1,
      needsAction: 0,
      total: 6
    });
    expect(readiness.completion).toMatchObject({
      requiredChecks: { ready: 10, total: 10, remaining: 0, percent: 100 },
      acceptance: { readyOrAvailable: 6, total: 6, remaining: 0, percent: 100 },
      blockers: { checks: [], acceptanceSteps: [] }
    });
  });

  it("supports JSON and alias routes", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createReadinessSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => buildM1Readiness({
        workspaceRoot: "/tmp/project",
        projectId: "project",
        sessionId: "session-a",
        model: "fixture",
        providerId: "fixture-provider",
        setupConfigured: true,
        toolCount: 4,
        mcpToolCount: 0,
        mcpConfigured: 0,
        pinnedContextCount: 1,
        historyMessages: 2,
        userTurns: 1,
        backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
        healthStatus: "ok",
        learningEnabled: true,
        preactionDeny: true,
        setupPolicy: {
          completedAt: SETUP_COMPLETED_AT,
          mcpPolicy: "configured",
          subagentPolicy: "manual-researcher-coder",
          realtimePolicy: "terminal-streaming-passive",
          notificationPolicy: "permissions-watch-on-demand",
          smokePreference: "local-no-secret",
          sandboxRoots: ["/tmp/project"],
          verification: ["config-parse", "chat-config-load"]
        }
      })
    }));

    await expect(registry.dispatch("/readiness --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/m1", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/daily-driver", undefined)).resolves.toBe(true);

    const line = out.text().split("\n").find((value) => value.startsWith("{\"readiness\":"));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line!) as {
      readiness: {
        protocol: string;
        ok: boolean;
        requiredReady: number;
        requiredTotal: number;
        components: {
          setup: { configured: boolean; mcpPolicy?: string; smokePreference?: string; sandboxRootCount: number };
          realtime: { policy?: string; notificationPolicy?: string; smokePreference?: string; startsServer: boolean };
          team: { subagentPolicy?: string; backgroundTasks: { done: number } };
        };
        acceptanceRun: {
          protocol: string;
          receiptOnly: boolean;
          preflight: { status: string; ready: number; needsAction: number; available: number; total: number; next: string[] };
          commandQueue: {
            mode: string;
            commands: string[];
            note: string;
            placeholderResolution?: {
              runnable: boolean;
              deduped: boolean;
              placeholders: Array<{ token: string; action: string; value?: string; sourceCommands: string[]; reason: string }>;
              omittedCommands: string[];
            };
          };
          placeholders: Array<{ token: string; description: string; sourceCommands: string[]; example: string }>;
          steps: Array<{
            id: string;
            status: string;
            preflightStatus: string;
            checkRefs: string[];
            commands: string[];
            commandPolicy: {
              protocol: string;
              mode: string;
              literalCommands: string[];
              parameterizedCommands: string[];
              parameterTokens: string[];
              runsCommands: boolean;
              guidance: string;
            };
            verification: { evidenceCommands: string[]; expectedEvidence: string[]; passCriteria: string[] };
            next: string[];
          }>;
        };
        completion: {
          protocol: string;
          requiredChecks: { ready: number; total: number; remaining: number; percent: number };
          acceptance: { ready: number; available: number; readyOrAvailable: number; needsAction: number; total: number; remaining: number; percent: number };
          blockers: { checks: string[]; acceptanceSteps: string[] };
          next: string[];
          summary: string;
        };
        routeCoverage: {
          protocol: string;
          status: string;
          coverage: { wired: number; total: number; ready: number; available: number; needsAction: number };
          bridgeCoverage: { status: string; expected: number; present: number; missing: number; expectedCommands: string[]; missingCommands: string[] };
          groups: Array<{
            id: string;
            status: string;
            wired: boolean;
            checkRefs: string[];
            inspectionCommands: string[];
            workflowCommands: string[];
            evidence: string[];
          }>;
          safety: { auditOnly: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
          next: string[];
          summary: string;
        };
        slashCommandCoverage: {
          protocol: string;
          releaseRequirement: string;
          status: string;
          modelBackedReceiptValidation: {
            protocol: string;
            releaseGate: string;
            sourceCommand: string;
            status: string;
            commands: number;
            scenarios: number;
            protocols: string[];
            requiredProtocols: string[];
            missingProtocols: string[];
          };
          commandRegistration: {
            status: string;
            expected: number;
            registered: number;
            missing: number;
            missingCommands: string[];
          };
          focusedTests: {
            status: string;
            totalComponents: number;
            readyComponents: number;
            needsActionComponents: number;
            testFiles: string[];
          };
          coverage: { registrationReady: boolean; testsReady: boolean; receiptValidationReady: boolean; releaseReady: boolean };
          next: string[];
        };
      };
    };
    expect(parsed.readiness.protocol).toBe("omega-chat-m1-readiness/v0");
    expect(parsed.readiness.ok).toBe(true);
    expect(parsed.readiness.requiredReady).toBe(parsed.readiness.requiredTotal);
    expect(parsed.readiness.components.setup).toMatchObject({
      configured: true,
      mcpPolicy: "configured",
      smokePreference: "local-no-secret",
      sandboxRootCount: 1
    });
    expect(parsed.readiness.components.realtime).toMatchObject({
      policy: "terminal-streaming-passive",
      notificationPolicy: "permissions-watch-on-demand",
      smokePreference: "local-no-secret",
      startsServer: false
    });
    expect(parsed.readiness.components.team).toMatchObject({
      subagentPolicy: "manual-researcher-coder",
      backgroundTasks: { done: 1 }
    });
    expect(parsed.readiness.slashCommandCoverage).toMatchObject({
      protocol: "omega-chat-m1-slash-command-coverage/v0",
      releaseRequirement: "REL2 every slash command tested",
      status: "ready",
      modelBackedReceiptValidation: {
        protocol: "omega-chat-slash-command-execution-coverage/v0",
        releaseGate: "REL2-slash-command-execution",
        sourceCommand: "/commands --all --json",
        status: "ready",
        protocols: expect.arrayContaining([...MODEL_BACKED_RECEIPT_PROTOCOLS]),
        requiredProtocols: [...MODEL_BACKED_RECEIPT_PROTOCOLS],
        missingProtocols: []
      },
      commandRegistration: {
        status: "ready",
        missing: 0,
        missingCommands: []
      },
      focusedTests: {
        status: "ready",
        needsActionComponents: 0
      },
      coverage: {
        registrationReady: true,
        testsReady: true,
        receiptValidationReady: true,
        releaseReady: true
      },
      next: ["/release run --json", "/release checklist --json", "/components --json"]
    });
    expect(parsed.readiness.slashCommandCoverage.modelBackedReceiptValidation.commands).toBeGreaterThan(4);
    expect(parsed.readiness.slashCommandCoverage.modelBackedReceiptValidation.scenarios).toBeGreaterThan(5);
    expect(parsed.readiness.acceptanceRun.protocol).toBe("omega-chat-m1-acceptance-run/v0");
    expect(parsed.readiness.acceptanceRun.receiptOnly).toBe(true);
    expect(parsed.readiness.acceptanceRun.preflight).toEqual({
      status: "ready",
      ready: 5,
      needsAction: 0,
      available: 1,
      total: 6,
      next: [
        "/setup status --json",
        "/setup bootstrap --write --yes --json",
        "/setup plan --answers <answers.json> --json",
        "/setup apply --answers <answers.json> --yes --json",
        "/setup check --json",
        "/setup verify --json",
        "/setup smoke --json"
      ]
    });
    expect(parsed.readiness.acceptanceRun.commandQueue).toMatchObject({
      mode: "runbook",
      note: "Run these literal commands in order to perform the M-1 acceptance runbook; this receipt does not run them.",
      placeholderResolution: {
        runnable: true,
        deduped: true,
        omittedCommands: ["/task <id> --json", "/cancel-task <id> --json", "/merge-task <id>"]
      }
    });
    expect(parsed.readiness.acceptanceRun.commandQueue.commands).toEqual([
      "/setup status --json",
      "/setup bootstrap --write --yes --json",
      "/setup plan --answers .omega/setup.answers.json --json",
      "/setup apply --answers .omega/setup.answers.json --yes --json",
      "/setup check --json",
      "/setup verify --json",
      "/setup smoke --json",
      "omega chat",
      "/help --cheatsheet",
      "/models --json",
      "/readiness --json",
      "/now --json",
      "/activity --json",
      "/queue --json",
      "/actions --json",
      "/terminal-setup --json",
      "/setup next --json",
      "/setup bootstrap --json",
      "/sandbox --json",
      "/permissions --json",
      "/permissions queue --json",
      "/permissions grants --json",
      "/capabilities --json",
      "/tools --json",
      "/platforms --json",
      "/platforms --parity --json",
      "/mcp --json",
      "/mcp list --json",
      "/resources --json",
      "/prompts --json",
      "/prompts registry --json",
      "/apps --json",
      "/plugins --json",
      "/skills --json",
      "/hooks --json",
      "/ide --json",
      "/memory --json",
      "/memory search chat --json",
      "/memory conflicts --json",
      "/memory conflict policy --json",
      "/realtime --json",
      "/realtime list --json",
      "/health --json",
      "/context --json",
      "/context next --json",
      "/pr-comments --json",
      "/workflow context-diff --json",
      "/add packages/cli/src/chat/readiness-surface.ts",
      "/read-only packages/cli/src/chat",
      "/map --json",
      "/test",
      "/agents --json",
      "/society --json",
      "/society plan --json",
      "/society form --goal verify chat release --json",
      "/society optimize --json",
      "/society schedule-plan --json",
      "/background researcher inspect local acceptance routing",
      "/tasks --json",
      "/handoff next --json",
      "/recap --json",
      "/summary --json",
      "/copy-context --json",
      "/release --json",
      "/release run --json",
      "/release evidence --json",
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json",
      "/handoff --json",
      "/sessions --json"
    ]);
    expect(new Set(parsed.readiness.acceptanceRun.commandQueue.commands).size).toBe(
      parsed.readiness.acceptanceRun.commandQueue.commands.length
    );
    expect(parsed.readiness.acceptanceRun.commandQueue.commands.indexOf("/setup apply --answers .omega/setup.answers.json --yes --json")).toBeLessThan(
      parsed.readiness.acceptanceRun.commandQueue.commands.indexOf("/setup check --json")
    );
    expect(parsed.readiness.acceptanceRun.commandQueue.commands.indexOf("/setup check --json")).toBeLessThan(
      parsed.readiness.acceptanceRun.commandQueue.commands.indexOf("/setup verify --json")
    );
    expect(parsed.readiness.acceptanceRun.commandQueue.commands.every((command) => !/<[^>]+>|\[[^\]]+\]/.test(command))).toBe(true);
    expect(parsed.readiness.acceptanceRun.steps.find((step) => step.id === "safe-team-lane")?.verification.evidenceCommands).toEqual(expect.arrayContaining([
      "/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
      "/society optimize --fitness <fitness.json> [--current <allocation.json>] --json"
    ]));
    expect(parsed.readiness.acceptanceRun.commandQueue.placeholderResolution?.placeholders).toEqual(expect.arrayContaining([
      expect.objectContaining({
        token: "<answers.json>",
        action: "resolved",
        value: ".omega/setup.answers.json",
        sourceCommands: ["/setup bootstrap --write --yes --json", "/setup bootstrap --json"]
      }),
      expect.objectContaining({
        token: "<file>",
        action: "resolved",
        value: "packages/cli/src/chat/readiness-surface.ts"
      }),
      expect.objectContaining({
        token: "<dir>",
        action: "resolved",
        value: "packages/cli/src/chat"
      }),
      expect.objectContaining({
        token: "[command]",
        action: "resolved",
        value: ""
      }),
      expect.objectContaining({
        token: "<task>",
        action: "resolved",
        value: "inspect local acceptance routing"
      }),
      expect.objectContaining({
        token: "<id>",
        action: "omitted",
        sourceCommands: ["/tasks --json", "/task <id> --json"]
      })
    ]));
    expect(parsed.readiness.completion).toEqual({
      protocol: "omega-chat-m1-completion/v0",
      requiredChecks: {
        ready: 10,
        total: 10,
        remaining: 0,
        percent: 100
      },
      acceptance: {
        ready: 5,
        available: 1,
        readyOrAvailable: 6,
        needsAction: 0,
        total: 6,
        remaining: 0,
        percent: 100
      },
      blockers: {
        checks: [],
        acceptanceSteps: []
      },
      next: ["/handoff --json"],
      summary: "M-1 required checks are ready; run the acceptance command queue to prove the milestone."
    });
    expect(parsed.readiness.routeCoverage).toMatchObject({
      protocol: "omega-chat-m1-route-coverage/v0",
      status: "wired",
      wiringStatus: "wired",
      sessionStatus: "ready",
      coverage: {
        wired: 9,
        total: 9,
        ready: 8,
        available: 1,
        needsAction: 0
      },
      wiring: {
        wired: 9,
        missing: 0,
        total: 9,
        allWired: true
      },
      sessionReadiness: {
        ready: 8,
        available: 1,
        needsAction: 0,
        blockers: []
      },
      safety: {
        auditOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      },
      next: ["/components --json", "/framework --json", "/commands --json", "/capabilities --json", "/health --json"]
    });
    expect(parsed.readiness.routeCoverage.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "setup-onboarding",
        status: "ready",
        inspectionCommands: expect.arrayContaining(["/setup next --json", "/onboarding --json", "/onboard --json", "/setup progress --json", "/setup questions --json", "/setup plan --json", "/setup bootstrap --json", "/setup verify --json", "/setup smoke --json", "/progress --json", "/blockers --json"]),
        workflowCommands: expect.arrayContaining([
          "/setup bootstrap --write --yes --json",
          "/setup plan --answers .omega/setup.answers.json --json"
        ]),
        workflowCommandPolicy: expect.objectContaining({
          mode: "literal-only",
          literalCommands: expect.arrayContaining(["/setup bootstrap --write --yes --json", "/setup wizard"]),
          parameterTokens: []
        })
      }),
      expect.objectContaining({
        id: "context-workflow",
        status: "ready",
        inspectionCommands: expect.arrayContaining(["/context next --json", "/map --json", "/handoff --json", "/pr-comments --json"]),
        workflowCommands: expect.arrayContaining(["/code <task>", "/test [command]"]),
        workflowCommandPolicy: expect.objectContaining({
          mode: "mixed",
          parameterizedCommands: expect.arrayContaining(["/code <task>", "/test [command]"]),
          parameterTokens: expect.arrayContaining(["<path>", "<task>", "<command>", "[command]"])
        })
      }),
      expect.objectContaining({
        id: "tools-mcp-apps",
        status: "ready",
        inspectionCommands: expect.arrayContaining([
          "/capabilities --json",
          "/tools --json",
          ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
          "/autonomy --json"
        ]),
        workflowCommands: expect.arrayContaining([
          "/resources read <uri> --live|--probe --json",
          "/prompts get <name> --live|--probe --json"
        ]),
        workflowCommandPolicy: expect.objectContaining({
          mode: "parameterized-only",
          runsCommands: false
        }),
        evidence: expect.arrayContaining(["liveProbe=explicit-only"])
      }),
      expect.objectContaining({
        id: "session-handoff",
        status: "ready",
        inspectionCommands: expect.arrayContaining(["/handoff next --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/copy-context --json", "/handoff --json"])
      }),
      expect.objectContaining({
        id: "memory-learning",
        inspectionCommands: expect.arrayContaining(["/memory search chat --json", "/memory conflicts --json", "/memory conflict policy --json"])
      }),
      expect.objectContaining({
        id: "realtime-notifications",
        inspectionCommands: expect.arrayContaining(["/realtime --json", "/realtime list --json", "/framework --json"])
      }),
      expect.objectContaining({
        id: "society-team",
        inspectionCommands: expect.arrayContaining([...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS])
      }),
      expect.objectContaining({
        id: "safety-health",
        inspectionCommands: expect.arrayContaining(CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS.filter((command) => command.startsWith("/permissions ")))
      })
    ]));
    expect(parsed.readiness.acceptanceRun.placeholders).toEqual(expect.arrayContaining([
      expect.objectContaining({
        token: "<answers.json>",
        description: expect.stringContaining("setup answer file"),
        sourceCommands: expect.arrayContaining(["/setup bootstrap --write --yes --json", "/setup bootstrap --json", "/setup questions --json", "/setup plan --json"]),
        example: ".omega/setup.answers.json"
      }),
      expect.objectContaining({
        token: "[command]",
        sourceCommands: expect.arrayContaining(["/commands /test --json", "/setup verify --json"])
      }),
      expect.objectContaining({
        token: "<task>",
        sourceCommands: expect.arrayContaining(["/workflow context-diff --json", "/acceptance --json"])
      })
    ]));
    expect(parsed.readiness.acceptanceRun.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "setup-dry-run-apply",
        status: "not-run",
        preflightStatus: "ready",
        checkRefs: ["setup"],
        commands: expect.arrayContaining([
          "/setup bootstrap --write --yes --json",
          "/setup plan --answers <answers.json> --json",
          "/setup apply --answers <answers.json> --yes --json",
          "/setup check --json",
          "/setup verify --json",
          "/setup smoke --json"
        ]),
        commandPolicy: expect.objectContaining({
          protocol: "omega-chat-route-command-policy/v0",
          mode: "mixed",
          literalCommands: ["/setup status --json", "/setup bootstrap --write --yes --json", "/setup check --json", "/setup verify --json", "/setup smoke --json"],
          parameterizedCommands: [
            "/setup plan --answers <answers.json> --json",
            "/setup apply --answers <answers.json> --yes --json"
          ],
          parameterTokens: ["<answers.json>"],
          runsCommands: false
        }),
        verification: expect.objectContaining({
          evidenceCommands: expect.arrayContaining([...SETUP_PROOF_EVIDENCE_COMMANDS]),
          expectedEvidence: expect.arrayContaining([...SETUP_PROOF_EXPECTED_EVIDENCE]),
          passCriteria: expect.arrayContaining([
            "dry-run succeeds before apply",
            "apply receipt writes only non-secret project config"
          ])
        }),
        next: expect.arrayContaining(["/setup bootstrap --write --yes --json", "/setup plan --answers <answers.json> --json"])
      }),
      expect.objectContaining({
        id: "start-orient",
        status: "not-run",
        preflightStatus: "ready",
        commands: expect.arrayContaining(["omega chat", "/models --json"]),
        verification: expect.objectContaining({
          evidenceCommands: expect.arrayContaining(["/help --cheatsheet", "/models --json", "/readiness --json"]),
          expectedEvidence: expect.arrayContaining(["omega-chat-m1-readiness/v0 reports no model turn for orientation"]),
          passCriteria: expect.arrayContaining([
            "operator can discover setup, model, readiness, and acceptance commands from chat"
          ])
        })
      }),
      expect.objectContaining({
        id: "inspect-organs",
        status: "not-run",
        preflightStatus: "ready",
        commands: expect.arrayContaining([...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS]),
        verification: expect.objectContaining({
          evidenceCommands: expect.arrayContaining([...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS]),
          expectedEvidence: expect.arrayContaining([
            "tool/MCP/platform inspection receipts for /platforms, /platforms --parity, /mcp, /mcp list, /resources, /prompts, /prompts registry, /apps, /plugins, /skills, /hooks, and /ide default to command-only/no-live-probe evidence"
          ]),
          passCriteria: expect.arrayContaining([
            "default tool/MCP/platform inspection does not live-probe; MCP resource/prompt reads require explicit --live or --probe"
          ])
        })
      }),
      expect.objectContaining({
        id: "safe-team-lane",
        preflightStatus: "available",
        checkRefs: ["team"],
        commandPolicy: expect.objectContaining({
          mode: "mixed",
          parameterizedCommands: expect.arrayContaining(["/background researcher <task>", "/task <id> --json", "/cancel-task <id> --json", "/merge-task <id>"]),
          parameterTokens: ["<task>", "<id>"],
          runsCommands: false
        }),
        verification: expect.objectContaining({
          evidenceCommands: expect.arrayContaining(["/agents --json", "/society --json", "/tasks --json"]),
          passCriteria: expect.arrayContaining(["delegation starts only after roster/society inspection"])
        })
      }),
      expect.objectContaining({
        id: "handoff",
        preflightStatus: "ready",
        commands: ["/handoff next --json", "/recap --json", "/summary --json", "/copy-context --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/handoff --json", "/sessions --json"],
        verification: expect.objectContaining({
          expectedEvidence: expect.arrayContaining([
            "omega-chat-copy/v0 includes context source and fallback text when clipboard is unavailable",
            "omega-chat-m1-release/v0 embeds omega-chat-m1-release-verification/v0 proof block",
            "omega-chat-m1-release-run/v0 persists an omega-chat-m1-release-run-artifact/v0 workspace artifact",
            "omega-chat-m1-release-run-artifact-inspection/v0 inspects persisted release-run artifacts without raw child output",
            "omega-chat-m1-release-package-proof/v0 executes the final package proof after the read-only package verdict",
            "omega-chat-m1-release-package-proof-artifact-inspection/v0 inspects persisted package-proof evidence without rerunning package commands",
            "omega-chat-m1-release-package/v0 reports release package status over release gates, persisted evidence, candidate status, and handoff package commands",
            `omega-chat-m1-release-handoff-package/v0 at release.handoffPackage lists first-release packageCommands: ${RELEASE_HANDOFF_PACKAGE_COMMANDS.join(", ")}`,
            "omega-chat-sessions/v0 lists the durable session"
          ])
        })
      })
    ]));
    expect(parsed.readiness.acceptanceRun.steps.every((step) => step.commandPolicy.runsCommands === false)).toBe(true);
    expect(out.text()).toContain("readiness: M-1 usable terminal chat layer");
    expect(out.text()).toContain("completion");
    expect(out.text()).toContain("100% checks");
    expect(out.text()).toContain("routes");
    expect(out.text()).toContain("9/9 wired");
    expect(out.text()).toContain("receipts ready");
    expect(out.text()).toContain("acceptance:");
    expect(out.text()).toContain("summary");
    expect(out.text()).toContain("queue");
    expect(out.text()).toContain("placeholders");
    expect(out.text()).toContain("verify");
    expect(out.text()).toContain(["/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...RELEASE_HANDOFF_PACKAGE_COMMANDS].join(" -> "));
  });

  it("rejects unexpected args as typed command errors", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createReadinessSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => {
        throw new Error("invalid args should not build readiness");
      }
    }));

    await expect(registry.dispatch("/readiness now --json", undefined)).resolves.toBe(true);

    expect(JSON.parse(out.text()) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/readiness",
        reason: "invalid-arguments",
        valid: ["--json"]
      })
    });
  });

  it("exposes M-1 completion directly through /progress aliases", async () => {
    const out = capture();
    let builds = 0;
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createM1ProgressSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => {
        builds += 1;
        return buildM1Readiness({
          workspaceRoot: "/tmp/project",
          projectId: "project",
          sessionId: "session-a",
          model: "fixture",
          providerId: "fixture-provider",
          setupConfigured: false,
          toolCount: 4,
          mcpToolCount: 1,
          mcpConfigured: 1,
          pinnedContextCount: 0,
          historyMessages: 0,
          userTurns: 0,
          backgroundTasks: { running: 0, done: 0, failed: 0, stale: 0 },
          healthStatus: "ok",
          learningEnabled: true,
          preactionDeny: false
        });
      }
    }));

    await expect(registry.dispatch("/progress --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/left", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/remaining now --json", undefined)).resolves.toBe(true);

    const progressLine = out.text().split("\n").find((line) => line.startsWith("{\"progress\":"));
    expect(progressLine).toBeDefined();
    const parsed = JSON.parse(progressLine!) as {
      progress: {
        protocol: string;
        command: string;
        aliases: string[];
        sourceCommand: string;
        requiredChecks: { ready: number; total: number; remaining: number; percent: number };
        acceptance: { readyOrAvailable: number; total: number; remaining: number; percent: number };
        blockers: { checks: string[]; acceptanceSteps: string[] };
        bridge: {
          protocol: string;
          command: string;
          sourceCommand: string;
          releaseCommand: string;
          status: string;
          mode: string;
          blockers: { checks: string[]; acceptanceSteps: string[] };
          blockedChecks: Array<{ id: string; command: string; evidence: string }>;
          blockedAcceptanceSteps: Array<{ id: string; preflightStatus: string; checkRefs: string[] }>;
          commandQueue: {
            mode: string;
            commands: string[];
            nextCommand: string | null;
            commandPolicy: { protocol: string; mode: string; runsCommands: boolean };
            topLevelCommandNotRun: boolean;
          };
          commandPlans: Array<{ position: number; command: string; disposition: string; kind: string; execution: string }>;
          unblockPlan: {
            protocol: string;
            status: string;
            nextCommand: string | null;
            sequence: string[];
            groups: Array<{ id: string; kind: string; status: string; nextCommand: string | null; commands: string[]; sourceIds: string[] }>;
            verifyCommands: string[];
            safety: { receiptOnly: boolean; runsCommands: boolean; modelTurn: boolean };
          };
          safety: {
            receiptOnly: boolean;
            runsCommands: boolean;
            commandExecution: boolean;
            topLevelCommandNotRun: boolean;
          };
        };
        next: string[];
        safety: { writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
      };
    };
    expect(parsed.progress).toMatchObject({
      protocol: "omega-chat-m1-completion/v0",
      command: "/progress --json",
      aliases: ["/left --json", "/remaining --json", "/todo --json", "/m1-progress --json"],
      sourceCommand: "/readiness --json",
      requiredChecks: {
        ready: 7,
        total: 10,
        remaining: 3,
        percent: 70
      },
      acceptance: {
        readyOrAvailable: 2,
        total: 6,
        remaining: 4,
        percent: 33
      },
      blockers: {
        checks: ["setup", "context", "handoff"],
        acceptanceSteps: ["setup-dry-run-apply", "inspect-organs", "first-coding-task", "handoff"]
      },
      bridge: {
        protocol: "omega-chat-m1-release-remediation-bridge/v0",
        command: "/progress --json",
        sourceCommand: "/readiness --json",
        releaseCommand: "/release --json",
        status: "blocked",
        mode: "blockers",
        blockers: {
          checks: ["setup", "context", "handoff"],
          acceptanceSteps: ["setup-dry-run-apply", "inspect-organs", "first-coding-task", "handoff"]
        },
        commandQueue: {
          mode: "blockers",
          commands: ["/setup status --json", "/setup next --json", "/setup bootstrap --write --yes --json", "/context next --json", "/map --json", "/handoff next --json"],
          nextCommand: "/setup status --json",
          commandPolicy: {
            protocol: "omega-chat-route-command-policy/v0",
            mode: "literal-only",
            runsCommands: false
          },
          topLevelCommandNotRun: true
        },
        safety: {
          receiptOnly: true,
          runsCommands: false,
          commandExecution: false,
          topLevelCommandNotRun: true
        }
      },
      next: ["/setup next --json", "/setup bootstrap --write --yes --json", "/context next --json", "/map --json", "/handoff next --json", "/workflow context-diff --json"],
      safety: {
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.progress.bridge.blockedChecks.map((check) => check.id)).toEqual(["setup", "context", "handoff"]);
    expect(parsed.progress.bridge.blockedAcceptanceSteps.map((step) => step.id)).toEqual(["setup-dry-run-apply", "inspect-organs", "first-coding-task", "handoff"]);
    expect(parsed.progress.bridge.unblockPlan).toEqual(expect.objectContaining({
      protocol: "omega-chat-m1-release-unblock-plan/v0",
      status: "blocked",
      nextCommand: "/setup next --json",
      verifyCommands: ["/readiness --json", "/blockers --json", "/release --json"],
      safety: expect.objectContaining({ receiptOnly: true, runsCommands: false, modelTurn: false })
    }));
    expect(parsed.progress.bridge.unblockPlan.sequence).toEqual(expect.arrayContaining([
      "/setup next --json",
      "/context next --json",
      "/map --json",
      "/handoff next --json"
    ]));
    expect(parsed.progress.bridge.unblockPlan.groups.map((group) => group.id)).toEqual(expect.arrayContaining([
      "setup",
      "context",
      "handoff",
      "setup-dry-run-apply",
      "inspect-organs",
      "first-coding-task",
      "command-queue"
    ]));
    expect(parsed.progress.bridge.commandPlans).toEqual([
      expect.objectContaining({ position: 1, command: "/setup status --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 2, command: "/setup next --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 3, command: "/setup bootstrap --write --yes --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 4, command: "/context next --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 5, command: "/map --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 6, command: "/handoff next --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" })
    ]);
    expect(out.text()).toContain("M-1 progress:");
    expect(out.text()).toContain("receipt        omega-chat-m1-completion/v0");
    expect(out.text()).toContain("checks         7/10 ready (70%)");
    expect(out.text()).toContain("acceptance     2/6 ready/available (33%)");
    expect(out.text()).toContain("queue          blockers · 6 commands · next /setup status --json");
    expect(out.text()).toContain("bridge         omega-chat-m1-release-remediation-bridge/v0 · blocked · 6 plans");
    const errorLine = out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/remaining",
        reason: "invalid-arguments",
        valid: ["--json"],
        examples: ["/progress --json", "/left", "/remaining --json", "/todo --json", "/m1-progress --json"]
      })
    });
    expect(builds).toBe(2);
  });

  it("includes the ready acceptance command queue in /progress --json", async () => {
    const out = capture();
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: true,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 1,
      historyMessages: 2,
      userTurns: 1,
      backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false,
      setupPolicy: COMPLETED_SETUP_POLICY
    });
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createM1ProgressSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => readiness
    }));

    await expect(registry.dispatch("/progress --json", undefined)).resolves.toBe(true);

    const progressLine = out.text().split("\n").find((line) => line.startsWith("{\"progress\":"));
    expect(progressLine).toBeDefined();
    const parsed = JSON.parse(progressLine!) as {
      progress: {
        protocol: string;
        command: string;
        aliases: string[];
        sourceCommand: string;
        requiredChecks: { ready: number; total: number; remaining: number; percent: number };
        acceptance: { readyOrAvailable: number; total: number; remaining: number; percent: number };
        commandQueue: {
          mode: string;
          commands: string[];
          note: string;
          placeholderResolution?: {
            runnable: boolean;
            deduped: boolean;
            omittedCommands: string[];
          };
        };
      };
    };
    expect(parsed.progress).toMatchObject({
      protocol: "omega-chat-m1-completion/v0",
      command: "/progress --json",
      aliases: ["/left --json", "/remaining --json", "/todo --json", "/m1-progress --json"],
      sourceCommand: "/readiness --json",
      requiredChecks: { ready: 10, total: 10, remaining: 0, percent: 100 },
      acceptance: { readyOrAvailable: 6, total: 6, remaining: 0, percent: 100 },
      commandQueue: {
        mode: "runbook",
        note: "Run these literal commands in order to perform the M-1 acceptance runbook; this receipt does not run them.",
        placeholderResolution: {
          runnable: true,
          deduped: true,
          omittedCommands: ["/task <id> --json", "/cancel-task <id> --json", "/merge-task <id>"]
        }
      }
    });
    expect(parsed.progress.commandQueue.commands).toEqual(readiness.acceptanceRun.commandQueue.commands);
    expect(parsed.progress.commandQueue.commands).toContain(
      "/setup plan --answers .omega/setup.answers.json --json"
    );
    expect(parsed.progress.commandQueue.commands.length).toBeGreaterThan(0);
    expect(parsed.progress.commandQueue.commands.every((command) => !/<[^>]+>|\[[^\]]+\]/.test(command))).toBe(true);
  });

  it("exposes deterministic local todos through /todos", async () => {
    const out = capture();
    let builds = 0;
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createTodosSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => {
        builds += 1;
        return buildM1Readiness({
          workspaceRoot: "/tmp/project",
          projectId: "project",
          sessionId: "session-a",
          model: "fixture",
          providerId: "fixture-provider",
          setupConfigured: false,
          toolCount: 4,
          mcpToolCount: 1,
          mcpConfigured: 1,
          pinnedContextCount: 0,
          historyMessages: 0,
          userTurns: 0,
          backgroundTasks: { running: 1, done: 0, failed: 1, stale: 2 },
          healthStatus: "ok",
          learningEnabled: true,
          preactionDeny: false
        });
      }
    }));

    await expect(registry.dispatch("/todos --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/todos", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/todos now --json", undefined)).resolves.toBe(true);

    const todosLine = out.text().split("\n").find((line) => line.startsWith("{\"todos\":"));
    expect(todosLine).toBeDefined();
    const parsed = JSON.parse(todosLine!) as {
      todos: {
        protocol: string;
        command: string;
        aliases: string[];
        sourceCommands: string[];
        status: string;
        summary: string;
        counts: { open: number; requiredChecks: number; acceptanceSteps: number; backgroundTasks: number; total: number };
        requiredChecks: { ready: number; total: number; remaining: number; percent: number };
        acceptance: { readyOrAvailable: number; total: number; remaining: number; percent: number };
        blockers: { checks: string[]; acceptanceSteps: string[] };
        backgroundTasks: { running: number; done: number; failed: number; stale: number; cancelled: number };
        items: Array<{
          id: string;
          kind: string;
          status: string;
          command: string;
          next: string[];
          sourceCommand: string;
          blockedBy?: string[];
          checkRefs?: string[];
        }>;
        commandQueue: { mode: string; commands: string[] };
        next: string[];
        safety: {
          receiptOnly: boolean;
          runsCommands: boolean;
          writes: boolean;
          startsServer: boolean;
          readsSecrets: boolean;
          liveNetwork: boolean;
          modelTurn: boolean;
        };
      };
    };
    expect(parsed.todos).toMatchObject({
      protocol: "omega-chat-todos/v0",
      command: "/todos --json",
      aliases: [],
      sourceCommands: ["/readiness --json", "/progress --json", "/blockers --json", "/tasks --json"],
      status: "needs-action",
	      summary: "4 required checks, 5 acceptance steps, and 2 background task groups need action.",
	      counts: {
	        open: 11,
	        requiredChecks: 4,
	        acceptanceSteps: 5,
	        backgroundTasks: 2,
	        total: 11
	      },
	      requiredChecks: { ready: 6, total: 10, remaining: 4, percent: 60 },
	      acceptance: { readyOrAvailable: 1, total: 6, remaining: 5, percent: 17 },
	      blockers: {
	        checks: ["setup", "context", "health", "handoff"],
	        acceptanceSteps: ["setup-dry-run-apply", "inspect-organs", "first-coding-task", "safe-team-lane", "handoff"]
	      },
      backgroundTasks: { running: 1, done: 0, failed: 1, stale: 2, cancelled: 0 },
	      commandQueue: {
	        mode: "blockers",
		        commands: ["/setup status --json", "/setup next --json", "/setup bootstrap --write --yes --json", "/tasks --json", "/doctor --json", "/context next --json"]
	      },
      next: expect.arrayContaining(["/blockers --json", "/progress --json", "/tasks --json"]),
      safety: {
        receiptOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
	    expect(parsed.todos.items).toEqual([
	      expect.objectContaining({ id: "check:setup", kind: "required-check", status: "open", command: "/setup next --json" }),
	      expect.objectContaining({ id: "check:context", kind: "required-check", status: "open", command: "/context --json" }),
	      expect.objectContaining({ id: "check:health", kind: "required-check", status: "open", command: "/health --json", next: expect.arrayContaining(["/tasks --json", "/doctor --json"]) }),
	      expect.objectContaining({ id: "check:handoff", kind: "required-check", status: "open", command: "/handoff --json" }),
      expect.objectContaining({
        id: "acceptance:setup-dry-run-apply",
        kind: "acceptance-step",
        status: "blocked",
        blockedBy: ["setup"],
        checkRefs: ["setup"]
      }),
      expect.objectContaining({
        id: "acceptance:inspect-organs",
        kind: "acceptance-step",
        status: "blocked",
        blockedBy: expect.arrayContaining(["setup", "context"])
	      }),
	      expect.objectContaining({ id: "acceptance:first-coding-task", kind: "acceptance-step", status: "blocked", blockedBy: ["context", "workflow"] }),
	      expect.objectContaining({ id: "acceptance:safe-team-lane", kind: "acceptance-step", status: "blocked", blockedBy: ["team"], checkRefs: ["team"] }),
	      expect.objectContaining({ id: "acceptance:handoff", kind: "acceptance-step", status: "blocked", blockedBy: ["handoff"] }),
      expect.objectContaining({ id: "background:failed", kind: "background-task", status: "open", command: "/tasks --json" }),
      expect.objectContaining({ id: "background:stale", kind: "background-task", status: "open", command: "/tasks --json" })
    ]);
    expect(out.text()).toContain("M-1 todos:");
    expect(out.text()).toContain("receipt        omega-chat-todos/v0");
    expect(out.text()).toContain("status         needs-action");
	    expect(out.text()).toContain("open           11/11");
    const errorLine = out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/todos",
        reason: "invalid-arguments",
        valid: ["--json"],
        examples: ["/todos --json"]
      })
    });
    expect(builds).toBe(2);
  });

  it("reports ready local todos when readiness and acceptance are clear", async () => {
    const out = capture();
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: true,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 1,
      historyMessages: 2,
      userTurns: 1,
      backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false,
      setupPolicy: COMPLETED_SETUP_POLICY
    });
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createTodosSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => readiness
    }));

    await expect(registry.dispatch("/todos --json", undefined)).resolves.toBe(true);

    const todosLine = out.text().split("\n").find((line) => line.startsWith("{\"todos\":"));
    expect(todosLine).toBeDefined();
    const parsed = JSON.parse(todosLine!) as {
      todos: {
        status: string;
        summary: string;
        counts: { open: number; total: number };
        items: unknown[];
        commandQueue: { mode: string; commands: string[] };
        next: string[];
      };
    };
    expect(parsed.todos).toMatchObject({
      status: "ready",
      summary: "No open M-1 todos; run the acceptance command queue or release proof.",
      counts: { open: 0, total: 0 },
      items: [],
      commandQueue: { mode: "runbook" }
    });
    expect(parsed.todos.next).toEqual(readiness.acceptanceRun.commandQueue.commands.slice(0, 8));
  });

  it("exposes M-1 blockers directly through /blockers aliases", async () => {
    const out = capture();
    let builds = 0;
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createM1BlockersSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => {
        builds += 1;
        return buildM1Readiness({
          workspaceRoot: "/tmp/project",
          projectId: "project",
          sessionId: "session-a",
          model: "fixture",
          providerId: "fixture-provider",
          setupConfigured: false,
          toolCount: 4,
          mcpToolCount: 1,
          mcpConfigured: 1,
          pinnedContextCount: 0,
          historyMessages: 0,
          userTurns: 0,
          backgroundTasks: { running: 0, done: 0, failed: 0, stale: 0 },
          healthStatus: "ok",
          learningEnabled: true,
          preactionDeny: false
        });
      }
    }));

    await expect(registry.dispatch("/blockers --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/blocked", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/next now --json", undefined)).resolves.toBe(true);

    const blockersLine = out.text().split("\n").find((line) => line.startsWith("{\"blockers\":"));
    expect(blockersLine).toBeDefined();
    const parsed = JSON.parse(blockersLine!) as {
      blockers: {
        protocol: string;
        command: string;
        aliases: string[];
        sourceCommand: string;
        status: string;
        summary: string;
        requiredChecks: { ready: number; total: number; remaining: number; percent: number };
        acceptance: { readyOrAvailable: number; total: number; remaining: number; percent: number };
        checks: Array<{ id: string; status: string; command: string; next: string[]; evidence: string }>;
        acceptanceSteps: Array<{ id: string; preflightStatus: string; checkRefs: string[]; next: string[]; commands: string[] }>;
        commandQueue: {
          mode: string;
          commands: string[];
          note: string;
          placeholderResolution?: {
            runnable: boolean;
            deduped: boolean;
            placeholders: Array<{ token: string; action: string; value?: string; sourceCommands: string[]; reason: string }>;
            omittedCommands: string[];
          };
        };
        bridge: {
          protocol: string;
          command: string;
          sourceCommand: string;
          releaseCommand: string;
          status: string;
          mode: string;
          blockers: { checks: string[]; acceptanceSteps: string[] };
          blockedChecks: Array<{ id: string; command: string; evidence: string }>;
          blockedAcceptanceSteps: Array<{ id: string; preflightStatus: string; checkRefs: string[] }>;
          commandQueue: {
            mode: string;
            commands: string[];
            nextCommand: string | null;
            commandPolicy: { protocol: string; mode: string; runsCommands: boolean };
            topLevelCommandNotRun: boolean;
          };
          commandPlans: Array<{ position: number; command: string; disposition: string; kind: string; execution: string }>;
          unblockPlan: {
            protocol: string;
            status: string;
            nextCommand: string | null;
            sequence: string[];
            groups: Array<{ id: string; kind: string; status: string; nextCommand: string | null; commands: string[]; sourceIds: string[] }>;
            verifyCommands: string[];
            safety: { receiptOnly: boolean; runsCommands: boolean; modelTurn: boolean };
          };
          safety: {
            receiptOnly: boolean;
            runsCommands: boolean;
            commandExecution: boolean;
            topLevelCommandNotRun: boolean;
          };
        };
        next: string[];
        safety: { writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
      };
    };
    expect(parsed.blockers).toMatchObject({
      protocol: "omega-chat-m1-blockers/v0",
      command: "/blockers --json",
      aliases: ["/blocked --json", "/m1-blockers --json", "/next --json"],
      sourceCommand: "/readiness --json",
      status: "blocked",
      summary: "3 required checks and 4 acceptance steps need action.",
      requiredChecks: { ready: 7, total: 10, remaining: 3, percent: 70 },
      acceptance: { readyOrAvailable: 2, total: 6, remaining: 4, percent: 33 },
      commandQueue: {
        mode: "blockers",
        commands: ["/setup status --json", "/setup next --json", "/setup bootstrap --write --yes --json", "/context next --json", "/map --json", "/handoff next --json"]
      },
      bridge: {
        protocol: "omega-chat-m1-release-remediation-bridge/v0",
        command: "/blockers --json",
        sourceCommand: "/readiness --json",
        releaseCommand: "/release --json",
        status: "blocked",
        mode: "blockers",
        blockers: {
          checks: ["setup", "context", "handoff"],
          acceptanceSteps: ["setup-dry-run-apply", "inspect-organs", "first-coding-task", "handoff"]
        },
        commandQueue: {
          mode: "blockers",
          commands: ["/setup status --json", "/setup next --json", "/setup bootstrap --write --yes --json", "/context next --json", "/map --json", "/handoff next --json"],
          nextCommand: "/setup status --json",
          commandPolicy: {
            protocol: "omega-chat-route-command-policy/v0",
            mode: "literal-only",
            runsCommands: false
          },
          topLevelCommandNotRun: true
        },
        safety: {
          receiptOnly: true,
          runsCommands: false,
          commandExecution: false,
          topLevelCommandNotRun: true
        }
      },
      next: ["/setup next --json", "/setup bootstrap --write --yes --json", "/context next --json", "/map --json", "/handoff next --json", "/workflow context-diff --json"],
      safety: {
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.blockers.bridge.blockedChecks.map((check) => check.id)).toEqual(["setup", "context", "handoff"]);
    expect(parsed.blockers.bridge.blockedAcceptanceSteps.map((step) => step.id)).toEqual(["setup-dry-run-apply", "inspect-organs", "first-coding-task", "handoff"]);
    expect(parsed.blockers.bridge.unblockPlan).toEqual(expect.objectContaining({
      protocol: "omega-chat-m1-release-unblock-plan/v0",
      status: "blocked",
      nextCommand: "/setup next --json",
      verifyCommands: ["/readiness --json", "/blockers --json", "/release --json"],
      safety: expect.objectContaining({ receiptOnly: true, runsCommands: false, modelTurn: false })
    }));
      expect(parsed.blockers.bridge.unblockPlan.sequence).toEqual(expect.arrayContaining([
        "/setup next --json",
        "/setup bootstrap --write --yes --json",
        "/context next --json",
        "/map --json",
        "/handoff next --json"
    ]));
    expect(parsed.blockers.bridge.unblockPlan.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "setup",
        kind: "required-check",
        nextCommand: "/setup next --json",
        sourceIds: ["setup"]
      }),
      expect.objectContaining({
        id: "context",
        kind: "required-check",
        nextCommand: "/context next --json",
        sourceIds: ["context"]
      }),
      expect.objectContaining({
        id: "handoff",
        kind: "required-check",
        nextCommand: "/handoff next --json",
        sourceIds: ["handoff"]
      }),
      expect.objectContaining({
        id: "command-queue",
        kind: "command-queue",
        status: "blocked"
      })
    ]));
    expect(parsed.blockers.bridge.commandPlans).toEqual([
      expect.objectContaining({ position: 1, command: "/setup status --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 2, command: "/setup next --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 3, command: "/setup bootstrap --write --yes --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 4, command: "/context next --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 5, command: "/map --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ position: 6, command: "/handoff next --json", disposition: "eligible", kind: "chat-command-only", execution: "not-run" })
    ]);
    expect(parsed.blockers.checks).toEqual([
      expect.objectContaining({ id: "setup", status: "needs-action", command: "/setup next --json" }),
      expect.objectContaining({ id: "context", status: "needs-action", command: "/context --json" }),
      expect.objectContaining({ id: "handoff", status: "needs-action", command: "/handoff --json" })
    ]);
    expect(parsed.blockers.acceptanceSteps).toEqual([
      expect.objectContaining({ id: "setup-dry-run-apply", preflightStatus: "needs-action", checkRefs: ["setup"] }),
      expect.objectContaining({ id: "inspect-organs", preflightStatus: "needs-action", checkRefs: expect.arrayContaining(["setup", "context"]) }),
      expect.objectContaining({ id: "first-coding-task", preflightStatus: "needs-action", checkRefs: ["context", "workflow"] }),
      expect.objectContaining({ id: "handoff", preflightStatus: "needs-action", checkRefs: ["handoff"] })
    ]);
    expect(out.text()).toContain("M-1 blockers:");
    expect(out.text()).toContain("receipt        omega-chat-m1-blockers/v0");
    expect(out.text()).toContain("setup              needs-action /setup next --json");
    expect(out.text()).toContain("queue          blockers");
    expect(out.text()).toContain("bridge         omega-chat-m1-release-remediation-bridge/v0 · blocked · 6 plans");
    expect(out.text()).toContain("unblock plan:");
    expect(out.text()).toMatch(/next\s+\/setup next --json/);
    expect(out.text()).toMatch(/verify\s+\/readiness --json -> \/blockers --json -> \/release --json/);
    expect(out.text()).toContain("context                required-check  /context next --json");
    expect(out.text()).toContain("handoff                required-check  /handoff next --json");
    const errorLine = out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/next",
        reason: "invalid-arguments",
        valid: ["--json"],
        examples: ["/blockers --json", "/blocked", "/m1-blockers --json", "/next --json"]
      })
    });
    expect(builds).toBe(2);
  });

  it("exposes component route coverage directly through /components aliases", async () => {
    const out = capture();
    let builds = 0;
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createComponentRoutesSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => {
        builds += 1;
        return buildM1Readiness({
          workspaceRoot: "/tmp/project",
          projectId: "project",
          sessionId: "session-a",
          model: "fixture",
          providerId: "fixture-provider",
          setupConfigured: true,
          toolCount: 4,
          mcpToolCount: 1,
          mcpConfigured: 1,
          pinnedContextCount: 1,
          historyMessages: 2,
          userTurns: 1,
          backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
          healthStatus: "ok",
          learningEnabled: true,
          preactionDeny: false,
          lastWorkflowReceipt: workflowReceipt(),
          setupPolicy: COMPLETED_SETUP_POLICY
        });
      }
    }));

    await expect(registry.dispatch("/components --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/routes --verbose", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/wiring bogus --json", undefined)).resolves.toBe(true);

    const componentLine = out.text().split("\n").find((line) => line.startsWith("{\"componentRoutes\":"));
    expect(componentLine).toBeDefined();
    const parsed = JSON.parse(componentLine!) as {
      componentRoutes: {
        protocol: string;
        status: string;
        wiringStatus: string;
        sessionStatus: string;
        coverage: { wired: number; total: number; ready: number; available: number; needsAction: number };
        wiring: { wired: number; missing: number; total: number; allWired: boolean };
        sessionReadiness: { ready: number; available: number; needsAction: number; blockers: string[] };
        bridgeCoverage: { status: string; expected: number; present: number; missing: number; expectedCommands: string[]; missingCommands: string[] };
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: { available: boolean; summary: readonly string[] };
        };
        operatorSummary: {
          protocol: string;
          status: string;
          headline: string;
          nextCommand: string;
          displayNextCommand: string;
          primaryPath: string[];
          displayPrimaryPath: string[];
          componentAuditCommands: string[];
          displayComponentAuditCommands: string[];
          groups: { ready: string[]; available: string[]; needsAction: string[] };
          localWiring: { status: string; wired: number; total: number; nextCommands: string[]; displayNextCommands: string[] };
          backendBoundary: { status: string; detail: string; defaultSafeSurface: string };
          userValue: { covered: number; total: number; summary: string };
          safety: Record<string, boolean>;
        };
        releaseManifest: {
          userValueAudit: {
            protocol: string;
            status: string;
            total: number;
            covered: number;
            needsAction: number;
            requiredChecks: string[];
            next: string[];
            safety: { noShell: boolean; noNetwork: boolean; noWrites: boolean; noModelTurn: boolean };
          };
          endToEndWiringAudit: {
            protocol: string;
            status: string;
            total: number;
            covered: number;
            needsAction: number;
            requiredChecks: string[];
            priorityStages: string[];
            next: string[];
            safety: { noShell: boolean; noNetwork: boolean; noWrites: boolean; noModelTurn: boolean };
          };
          commandRegistrationProof: {
            protocol: string;
            status: string;
            source: string;
            totalComponents: number;
            readyComponents: number;
            needsActionComponents: number;
            expected: number;
            registered: number;
            missing: number;
            missingCommands: string[];
            safety: { noShell: boolean; noNetwork: boolean; noWrites: boolean; noModelTurn: boolean };
          };
          focusedTestProof: {
            protocol: string;
            status: string;
            totalComponents: number;
            readyComponents: number;
            needsActionComponents: number;
            testFiles: string[];
            safety: { noShell: boolean; noNetwork: boolean; noWrites: boolean; noModelTurn: boolean };
          };
          userWiringAudit: {
            protocol: string;
            status: string;
            releaseOrder: string[];
            defaultSafeSurface: string;
            visibleRoutes: Array<{
              id: string;
              label: string;
              status: string;
              mode: string;
              defaultSurface: string;
              userOutcome: string;
              provesWith: string;
              commands: string[];
              evidence: string;
            }>;
            backendBoundaries: Array<{
              id: string;
              label: string;
              status: string;
              mode: string;
              defaultSurface: string;
              reason: string;
              localFallback: string[];
            }>;
            counts: {
              totalVisible: number;
              localDefault: number;
              manualReceipt: number;
              guardedAction: number;
              hiddenBackend: number;
              needsAction: number;
            };
            next: string[];
            safety: { noShell: boolean; noNetwork: boolean; noWrites: boolean; noModelTurn: boolean };
          };
          components: Array<{
            id: string;
            userValueAudit: {
              status: string;
              helpsChatUserBy: string;
              nextCommand: string;
              releaseRelevance: string;
              checks: Array<{ id: string; status: string; evidence: string; command?: string }>;
              safety: { noShell: boolean; noNetwork: boolean; noWrites: boolean; noModelTurn: boolean };
            };
            endToEndWiringAudit: {
              status: string;
              priorityStage: string;
              userOutcome: string;
              inspectCommands: string[];
              workflowCommands: string[];
              nextCommand: string;
              checks: Array<{ id: string; status: string; evidence: string; command?: string }>;
              safety: { noShell: boolean; noNetwork: boolean; noWrites: boolean; noModelTurn: boolean };
            };
            commandRegistrationProof: {
              status: string;
              source: string;
              expected: number;
              registered: number;
              missing: number;
              missingCommands: string[];
              commands: Array<{ command: string; token: string; status: string; resolvedName?: string }>;
            };
            focusedTestProof: {
              status: string;
              testFiles: string[];
              assertions: string[];
            };
          }>;
          priority: {
            protocol: string;
            policy: string;
            stages: Array<{ order: number; id: string; ownerCommand: string }>;
            safety: { modelTurn: boolean; liveNetwork: boolean; writes: boolean };
          };
        };
        safety: { auditOnly: boolean; deterministic: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        groups: Array<{
          id: string;
          status: string;
          inspectionCommands: string[];
          workflowCommands: string[];
          workflowCommandPolicy: {
            protocol: string;
            mode: string;
            literalCommands: string[];
            parameterizedCommands: string[];
            parameterTokens: string[];
            runsCommands: boolean;
            guidance: string;
          };
        }>;
        next: string[];
      };
    };
    expect(parsed.componentRoutes.workflow).toMatchObject({
      summary: "needs setup: next action Call component_status before claiming component integration is complete.",
      blocker: "needs setup: next action Call component_status before claiming component integration is complete.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.componentRoutes.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability yes; status organs no; three lanes yes; missing component_status; next action Call component_status before claiming component integration is complete.",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes"
    ]));
    expect(out.text()).toContain("workflow       needs setup: next action Call component_status before claiming component integration is complete. | inspect=/route last --json | control=/route elastic|auto|direct|organism|society");
    expect(parsed.componentRoutes).toMatchObject({
      protocol: "omega-chat-m1-route-coverage/v0",
      status: "wired",
      wiringStatus: "wired",
      sessionStatus: "ready",
      coverage: {
        wired: 9,
        total: 9,
        ready: 8,
        available: 1,
        needsAction: 0
      },
      wiring: {
        wired: 9,
        missing: 0,
        total: 9,
        allWired: true
      },
      sessionReadiness: {
        ready: 8,
        available: 1,
        needsAction: 0,
        blockers: []
      },
      bridgeCoverage: {
        status: "complete",
        expected: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        present: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        missing: 0,
        expectedCommands: [...CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS],
        missingCommands: []
      },
      safety: {
        auditOnly: true,
        deterministic: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      },
      next: ["/components --json", "/framework --json", "/commands --json", "/capabilities --json", "/health --json"]
    });
    expect(parsed.componentRoutes.operatorSummary).toMatchObject({
      protocol: "omega-chat-m1-route-operator-summary/v0",
      status: "ready",
      headline: "8 component groups ready and 1 available for terminal chat",
      nextCommand: "/components --json",
      displayNextCommand: "/components",
      primaryPath: [...CHAT_FRAMEWORK_ORGAN_COMMANDS, "/release checklist --json"],
      displayPrimaryPath: [...CHAT_FRAMEWORK_ORGAN_COMMANDS, "/release checklist --json"].map(displayChatCommandForHuman),
      componentAuditCommands: CHAT_FRAMEWORK_ORGAN_COMMANDS,
      displayComponentAuditCommands: CHAT_FRAMEWORK_ORGAN_COMMANDS.map(displayChatCommandForHuman),
      groups: {
        ready: expect.arrayContaining(["setup-onboarding", "tools-mcp-apps", "memory-learning", "realtime-notifications", "safety-health"]),
        available: ["society-team"],
        needsAction: []
      },
      localWiring: {
        status: "ready",
        wired: 10,
        total: 10,
        nextCommands: expect.arrayContaining(["/setup status --json", "/now --json", "/commands --json", "/memory --json", "/permissions --json"]),
        displayNextCommands: expect.arrayContaining(["/setup status --json", "/now", "/commands", "/memory", "/permissions"])
      },
      backendBoundary: {
        status: "hidden-or-manual",
        detail: "backend-required work stays hidden/manual/not-available; local receipts are the default surface",
        defaultSafeSurface: "/components --json"
      },
      userValue: {
        covered: 9,
        total: 9,
        summary: "9/9 components document how they help the chat user"
      },
      safety: expect.objectContaining({
        receiptOnly: true,
        commandOnly: true,
        runsCommands: false,
        liveNetwork: false,
        modelTurn: false
      })
    });
    expect(parsed.componentRoutes.releaseManifest.userValueAudit).toMatchObject({
      protocol: "omega-chat-m1-component-user-value-audit-summary/v0",
      status: "ready",
      total: 9,
      covered: 9,
      needsAction: 0,
      requiredChecks: ["helps-chat-user-by", "next-command", "safety", "release-relevance"],
      next: expect.arrayContaining([
        "/capabilities --json",
        "/memory --json",
        "/realtime --json",
        "/tasks --json",
        "/permissions --json"
      ]),
      safety: {
        noShell: true,
        noNetwork: true,
        noWrites: true,
        noModelTurn: true
      }
    });
    expect(parsed.componentRoutes.releaseManifest.endToEndWiringAudit).toMatchObject({
      protocol: "omega-chat-m1-component-end-to-end-wiring-audit-summary/v0",
      status: "ready",
      total: 9,
      covered: 9,
      needsAction: 0,
      requiredChecks: ["user-value", "inspection-route", "workflow-route", "command-registration", "focused-tests", "priority-stage", "safety"],
      priorityStages: ["onboarding", "required-components", "chat-ux", "slash-commands", "release-proof"],
      next: expect.arrayContaining(["/capabilities --json", "/memory --json", "/realtime --json", "/tasks --json", "/permissions --json"]),
      safety: {
        noShell: true,
        noNetwork: true,
        noWrites: true,
        noModelTurn: true
      }
    });
    expect(parsed.componentRoutes.releaseManifest.commandRegistrationProof).toMatchObject({
      protocol: "omega-chat-m1-component-command-registration-proof-summary/v0",
      status: "ready",
      source: "static-release-catalog",
      totalComponents: 9,
      readyComponents: 9,
      needsActionComponents: 0,
      missing: 0,
      missingCommands: [],
      safety: {
        noShell: true,
        noNetwork: true,
        noWrites: true,
        noModelTurn: true
      }
    });
    expect(parsed.componentRoutes.releaseManifest.commandRegistrationProof.expected).toBeGreaterThan(0);
    expect(parsed.componentRoutes.releaseManifest.commandRegistrationProof.registered).toBe(
      parsed.componentRoutes.releaseManifest.commandRegistrationProof.expected
    );
    expect(parsed.componentRoutes.releaseManifest.focusedTestProof).toMatchObject({
      protocol: "omega-chat-m1-component-focused-test-proof-summary/v0",
      status: "ready",
      totalComponents: 9,
      readyComponents: 9,
      needsActionComponents: 0,
      testFiles: expect.arrayContaining([
        "packages/cli/src/chat/readiness-surface.test.ts",
        "packages/cli/src/chat/slash-command-composition.test.ts",
        "packages/cli/src/chat/capability-surface.test.ts"
      ]),
      safety: {
        noShell: true,
        noNetwork: true,
        noWrites: true,
        noModelTurn: true
      }
    });
    expect(parsed.componentRoutes.releaseManifest.userWiringAudit).toMatchObject({
      protocol: "omega-chat-m1-component-user-wiring-audit/v0",
      status: "ready",
      releaseOrder: ["onboarding", "live-terminal", "commands", "components", "handoff"],
      defaultSafeSurface: "/components --json",
      counts: {
        totalVisible: 10,
        localDefault: 6,
        manualReceipt: 2,
        guardedAction: 2,
        hiddenBackend: 4,
        needsAction: 0
      },
      next: ["/home --json", "/setup next --json", "/now --json", "/components --json", "/copy-context --json", "/release checklist --json"],
      safety: {
        noShell: true,
        noNetwork: true,
        noWrites: true,
        noModelTurn: true
      }
    });
    expect(parsed.componentRoutes.releaseManifest.userWiringAudit.visibleRoutes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "setup-onboarding",
        mode: "local-default",
        provesWith: "/setup status --json",
        userOutcome: "finish first-run setup from one guided path"
      }),
      expect.objectContaining({
        id: "live-terminal-ux",
        mode: "local-default",
        provesWith: "/now --json",
        userOutcome: expect.stringContaining("loading")
      }),
      expect.objectContaining({
        id: "tools-mcp",
        mode: "manual-receipt",
        provesWith: "/capabilities --json",
        userOutcome: expect.stringContaining("MCP")
      }),
      expect.objectContaining({
        id: "tasks-background-lanes",
        mode: "guarded-action",
        provesWith: "/tasks --json",
        userOutcome: expect.stringContaining("background work")
      })
    ]));
    expect(parsed.componentRoutes.releaseManifest.userWiringAudit.backendBoundaries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "messaging-app-delivery",
        mode: "hidden-backend",
        defaultSurface: "hidden",
        localFallback: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
      }),
      expect.objectContaining({
        id: "cloud-backend-orchestration",
        mode: "hidden-backend",
        defaultSurface: "hidden",
        status: "not-available"
      })
    ]));
    expect(parsed.componentRoutes.releaseManifest.priority).toMatchObject({
      protocol: "omega-chat-release-priority/v0",
      policy: "pm-ordered-release-slices",
      stages: [
        expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
        expect.objectContaining({ order: 2, id: "required-components", ownerCommand: "/components --json" }),
        expect.objectContaining({ order: 3, id: "chat-ux", ownerCommand: "/activity --json" }),
        expect.objectContaining({ order: 4, id: "slash-commands", ownerCommand: "/commands --json" }),
        expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
      ],
      safety: expect.objectContaining({ modelTurn: false, liveNetwork: false, writes: false })
    });
    const valueAudits = new Map(
      parsed.componentRoutes.releaseManifest.components.map((component) => [component.id, component.userValueAudit])
    );
    const endToEndAudits = new Map(
      parsed.componentRoutes.releaseManifest.components.map((component) => [component.id, component.endToEndWiringAudit])
    );
    const commandProofs = new Map(
      parsed.componentRoutes.releaseManifest.components.map((component) => [component.id, component.commandRegistrationProof])
    );
    const focusedTestProofs = new Map(
      parsed.componentRoutes.releaseManifest.components.map((component) => [component.id, component.focusedTestProof])
    );
    expect(commandProofs.get("tools-mcp-apps")).toMatchObject({
      status: "ready",
      source: "static-release-catalog",
      missing: 0,
      missingCommands: [],
      commands: expect.arrayContaining([
        expect.objectContaining({ command: "/capabilities --json", token: "/capabilities", status: "registered" })
      ])
    });
    expect(commandProofs.get("memory-learning")).toMatchObject({
      status: "ready",
      commands: expect.arrayContaining([
        expect.objectContaining({ command: "/memory search chat --json", token: "/memory", status: "registered" }),
        expect.objectContaining({ command: "/correct <convention>", token: "/correct", status: "model-turn-workflow" })
      ])
    });
    expect(focusedTestProofs.get("setup-onboarding")).toMatchObject({
      status: "ready",
      testFiles: expect.arrayContaining(["packages/cli/src/auth-command.test.ts", "packages/cli/src/chat/setup-wizard.test.ts"]),
      assertions: expect.arrayContaining(["omega setup project contract"])
    });
    expect(valueAudits.get("tools-mcp-apps")).toMatchObject({
      status: "covered",
      helpsChatUserBy: expect.stringContaining("tools, MCP"),
      nextCommand: "/capabilities --json",
      releaseRelevance: expect.stringContaining("governed chat affordances"),
      safety: { noShell: true, noNetwork: true, noWrites: true, noModelTurn: true }
    });
    expect(valueAudits.get("memory-learning")).toMatchObject({
      helpsChatUserBy: expect.stringContaining("stored memory"),
      nextCommand: "/memory --json",
      safety: { noShell: true, noNetwork: true, noWrites: true, noModelTurn: true }
    });
    expect(valueAudits.get("realtime-notifications")).toMatchObject({
      helpsChatUserBy: expect.stringContaining("local realtime and notification receipts"),
      nextCommand: "/realtime --json",
      releaseRelevance: expect.stringContaining("cloud messaging stay hidden"),
      safety: { noShell: true, noNetwork: true, noWrites: true, noModelTurn: true }
    });
    expect(valueAudits.get("society-team")).toMatchObject({
      helpsChatUserBy: expect.stringContaining("background tasks"),
      nextCommand: "/tasks --json",
      releaseRelevance: expect.stringContaining("accountable to the chat user"),
      safety: { noShell: true, noNetwork: true, noWrites: true, noModelTurn: true }
    });
    expect(valueAudits.get("safety-health")).toMatchObject({
      helpsChatUserBy: expect.stringContaining("permissions"),
      nextCommand: "/permissions --json",
      safety: { noShell: true, noNetwork: true, noWrites: true, noModelTurn: true }
    });
    for (const id of ["tools-mcp-apps", "memory-learning", "realtime-notifications", "society-team", "safety-health"]) {
      expect(valueAudits.get(id)?.checks.map((check) => check.id)).toEqual([
        "helps-chat-user-by",
        "next-command",
        "safety",
        "release-relevance"
      ]);
      expect(valueAudits.get(id)?.checks.every((check) => check.status === "covered")).toBe(true);
      expect(endToEndAudits.get(id)).toMatchObject({
        status: "covered",
        priorityStage: "required-components",
        inspectCommands: expect.any(Array),
        workflowCommands: expect.any(Array),
        safety: { noShell: true, noNetwork: true, noWrites: true, noModelTurn: true }
      });
      expect(endToEndAudits.get(id)?.inspectCommands.length).toBeGreaterThan(0);
      expect(endToEndAudits.get(id)?.workflowCommands.length).toBeGreaterThan(0);
      expect(endToEndAudits.get(id)?.checks.map((check) => check.id)).toEqual([
        "user-value",
        "inspection-route",
        "workflow-route",
        "command-registration",
        "focused-tests",
        "priority-stage",
        "safety"
      ]);
      expect(endToEndAudits.get(id)?.checks.every((check) => check.status === "covered")).toBe(true);
    }
    expect(parsed.componentRoutes.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "setup-onboarding",
        inspectionCommands: expect.arrayContaining(["/setup next --json", "/onboarding --json", "/onboard --json", "/setup progress --json", "/setup questions --json", "/setup plan --json", "/setup bootstrap --json", "/setup verify --json", "/setup smoke --json", "/models --json", "/progress --json", "/blockers --json"]),
        workflowCommandPolicy: expect.objectContaining({
          protocol: "omega-chat-route-command-policy/v0",
          mode: "literal-only",
          parameterizedCommands: [],
          runsCommands: false
        })
      }),
      expect.objectContaining({
        id: "society-team",
        status: "available",
        inspectionCommands: expect.arrayContaining([...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS]),
        workflowCommands: expect.arrayContaining(["/background researcher <task>", "/delegate researcher <task>"]),
        workflowCommandPolicy: expect.objectContaining({
          mode: "parameterized-only",
          literalCommands: [],
          parameterTokens: expect.arrayContaining(["<task>"])
        })
      }),
      expect.objectContaining({
        id: "tools-mcp-apps",
        status: "ready",
        inspectionCommands: expect.arrayContaining([
          "/capabilities --json",
          "/tools --json",
          ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
          "/autonomy --json"
        ]),
        workflowCommands: expect.arrayContaining([
          "/resources read <uri> --live|--probe --json",
          "/prompts get <name> --live|--probe --json"
        ]),
        workflowCommandPolicy: expect.objectContaining({
          mode: "parameterized-only",
          parameterTokens: expect.arrayContaining(["<uri>", "<name>"]),
          runsCommands: false
        })
      }),
      expect.objectContaining({
        id: "memory-learning",
        inspectionCommands: expect.arrayContaining(["/memory search chat --json", "/memory conflicts --json", "/memory conflict policy --json"])
      }),
      expect.objectContaining({
        id: "realtime-notifications",
        inspectionCommands: expect.arrayContaining(["/realtime --json", "/realtime list --json", "/framework --json"])
      }),
      expect.objectContaining({
        id: "safety-health",
        inspectionCommands: expect.arrayContaining(CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS.filter((command) => command.startsWith("/permissions ")))
      })
    ]));
    expect(out.text()).toContain("component routes:");
    expect(out.text()).toContain("9/9 wired");
    expect(out.text()).toContain("operator:");
    expect(out.text()).toContain("summary       8 component groups ready and 1 available for terminal chat");
    expect(out.text()).toContain("next          /components");
    expect(out.text()).toContain(`path          ${CHAT_FRAMEWORK_ORGAN_COMMANDS.map(displayChatCommandForHuman).join(" -> ")} -> /release checklist`);
    expect(out.text()).toContain(`audit         ${CHAT_FRAMEWORK_ORGAN_COMMANDS.map(displayChatCommandForHuman).join(" -> ")}`);
    expect(out.text()).toContain("backend       backend-required work stays hidden/manual/not-available; local receipts are the default surface");
    expect(out.text()).toContain("policy");
    expect(out.text()).toContain("parameterized");
    expect(out.text()).toContain("user value");
    expect(out.text()).toContain("end-to-end");
    expect(out.text()).toContain("checks user-value, inspection-route, workflow-route, command-registration, focused-tests, priority-stage, safety");
    expect(out.text()).toContain("user wiring   ready · 6 local default · 2 manual receipts · 2 guarded actions · 4 hidden backend");
    expect(out.text()).toContain("release order onboarding -> live-terminal -> commands -> components -> handoff");
    expect(out.text()).toContain("user wiring:");
    expect(out.text()).toContain("local-default   setup-onboarding");
    expect(out.text()).toContain("manual-receipt  tools-mcp");
    expect(out.text()).toContain("guarded-action  tasks-background-lanes");
    expect(out.text()).toContain("hidden/backend:");
    expect(out.text()).toContain("hidden-backend  messaging-app-delivery");
    expect(out.text()).toContain("local areas:");
    expect(out.text()).toContain("memory-transparency");
    expect(out.text()).toContain("/memory --json -> /memory search chat --json");
    expect(out.text()).toContain("society-team-subagents");
    expect(out.text()).toContain("tools-mcp");
    expect(out.text()).toContain("active-turn-queue-status");
    expect(out.text()).toContain("backend boundaries:");
    expect(out.text()).toContain("messaging-app-delivery");
    expect(out.text()).toContain("cloud-backend-orchestration");
    expect(out.text()).toContain("hidden; hosted/cloud task orchestration");
    expect(out.text()).toContain("helps");
    expect(out.text()).toContain("release:");
    expect(out.text()).toContain("no shell · no network · no writes");
    const errorLine = out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/wiring",
        reason: "invalid-arguments",
        valid: ["--verbose", "--json"]
      })
    });
    expect(builds).toBe(2);
  });

  it("summarizes /components by default and keeps the full receipt behind --verbose (f0019)", async () => {
    // f0019 flow-maintainer-release: a bare /components printed about 240 lines of maintainer receipt
    // into the transcript. The default is now a short summary that names where the detail lives.
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createComponentRoutesSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => buildM1Readiness({
        workspaceRoot: "/tmp/project",
        projectId: "project",
        sessionId: "session-a",
        model: "fixture",
        providerId: "fixture-provider",
        setupConfigured: true,
        toolCount: 4,
        mcpToolCount: 1,
        mcpConfigured: 1,
        pinnedContextCount: 1,
        historyMessages: 2,
        userTurns: 1,
        backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
        healthStatus: "ok",
        learningEnabled: true,
        preactionDeny: false,
        lastWorkflowReceipt: workflowReceipt(),
        setupPolicy: COMPLETED_SETUP_POLICY
      })
    }));

    await expect(registry.dispatch("/components", undefined)).resolves.toBe(true);
    const summary = out.text();
    expect(summary.trim().split("\n").length).toBeLessThanOrEqual(12);
    expect(summary).toContain("component routes: 9/9 wired");
    expect(summary).toContain("8 component groups ready and 1 available for terminal chat");
    expect(summary).toContain("/components --verbose");
    expect(summary).toContain("/components --json");
    expect(summary).not.toContain("user wiring:");
    expect(summary).not.toContain("groups:");
    expect(summary).not.toContain("omega-chat-m1-route-coverage/v0");

    const verbose = capture();
    const verboseRegistry = new ChatSlashRegistry<undefined>();
    verboseRegistry.register(createComponentRoutesSlashCommand({
      io: { stdout: verbose.stdout },
      json: false,
      buildReadiness: () => buildM1Readiness({
        workspaceRoot: "/tmp/project",
        projectId: "project",
        sessionId: "session-a",
        model: "fixture",
        providerId: "fixture-provider",
        setupConfigured: true,
        toolCount: 4,
        mcpToolCount: 1,
        mcpConfigured: 1,
        pinnedContextCount: 1,
        historyMessages: 2,
        userTurns: 1,
        backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
        healthStatus: "ok",
        learningEnabled: true,
        preactionDeny: false,
        lastWorkflowReceipt: workflowReceipt(),
        setupPolicy: COMPLETED_SETUP_POLICY
      })
    }));
    await expect(verboseRegistry.dispatch("/components --verbose", undefined)).resolves.toBe(true);
    expect(verbose.text()).toContain("user wiring:");
    expect(verbose.text()).toContain("groups:");
    expect(verbose.text().trim().split("\n").length).toBeGreaterThan(40);
  });

  it("attaches the M-1 component release manifest to readiness and component route JSON", async () => {
    const out = capture();
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: false,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 0,
      historyMessages: 0,
      userTurns: 0,
      backgroundTasks: { running: 0, done: 0, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false
    });
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createReadinessSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => readiness
    }));
    registry.register(createComponentRoutesSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => readiness
    }));

    await expect(registry.dispatch("/readiness --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/components --json", undefined)).resolves.toBe(true);

    const readinessLine = out.text().split("\n").find((line) => line.startsWith("{\"readiness\":"));
    const componentLine = out.text().split("\n").find((line) => line.startsWith("{\"componentRoutes\":"));
    expect(readinessLine).toBeDefined();
    expect(componentLine).toBeDefined();
    const parsedReadiness = JSON.parse(readinessLine!) as {
      readiness: {
        routeCoverage: {
          releaseManifest: {
            protocol: string;
            releaseLabel: string;
            releaseVersionId: string;
            componentVersionIdFormat: string;
            ownerRoute: string;
            sourceCommand: string;
            phase: string;
            version: string;
            versionIdentity: {
              scope: string;
              releaseVersion: string;
              packageVersionsSynced: boolean;
              packageVersionMarker: string;
              note: string;
            };
            status: string;
            coverage: {
              total: number;
              versioned: number;
              ready: number;
              available: number;
              needsAction: number;
              missingDefinitions: number;
              missingRouteGroups: number;
            };
            missingDefinitions: string[];
            missingRouteGroups: string[];
            components: Array<{
              id: string;
              label: string;
              releaseLabel: string;
              releaseVersionId: string;
              componentVersionId: string;
              phase: string;
              version: string;
              versionIdentity: {
                scope: string;
                releaseVersion: string;
                packageVersionsSynced: boolean;
                packageVersionMarker: string;
                note: string;
              };
              status: string;
              wired: boolean;
              ownerRoute: string;
              safety: {
                auditOnly: boolean;
                deterministic: boolean;
                runsCommands: boolean;
                writes: boolean;
                startsServer: boolean;
                readsSecrets: boolean;
                liveNetwork: boolean;
                modelTurn: boolean;
              };
              summary: string;
            }>;
            safety: {
              auditOnly: boolean;
              deterministic: boolean;
              runsCommands: boolean;
              writes: boolean;
              startsServer: boolean;
              readsSecrets: boolean;
              liveNetwork: boolean;
              modelTurn: boolean;
            };
          };
        };
      };
    };
    const parsedComponents = JSON.parse(componentLine!) as {
      componentRoutes: {
        status: string;
        wiringStatus: string;
        sessionStatus: string;
        wiring: { wired: number; missing: number; total: number; allWired: boolean };
        sessionReadiness: { ready: number; available: number; needsAction: number; blockers: string[] };
        bridgeCoverage: { status: string; expected: number; present: number; missing: number; expectedCommands: string[]; missingCommands: string[] };
        releaseManifest: typeof parsedReadiness.readiness.routeCoverage.releaseManifest;
        groups: Array<{
          id: string;
          label: string;
          status: string;
          wired: boolean;
          release: {
            id: string;
            label: string;
            releaseLabel: string;
            releaseVersionId: string;
            componentVersionId: string;
            phase: string;
            version: string;
            versionIdentity: {
              scope: string;
              releaseVersion: string;
              packageVersionsSynced: boolean;
              packageVersionMarker: string;
              note: string;
            };
            status: string;
            wired: boolean;
            ownerRoute: string;
            safety: {
              auditOnly: boolean;
              deterministic: boolean;
              runsCommands: boolean;
              writes: boolean;
              startsServer: boolean;
              readsSecrets: boolean;
              liveNetwork: boolean;
              modelTurn: boolean;
            };
            summary: string;
          };
        }>;
      };
    };

    expect(parsedReadiness.readiness.routeCoverage.releaseManifest).toMatchObject({
      protocol: "omega-chat-m1-component-release-manifest/v0",
      releaseLabel: "omega-chat-terminal-baseline/m1-r0",
      releaseVersionId: "m1-r0",
      componentVersionIdFormat: "omega-chat.<component>@m1-r0",
      ownerRoute: "/components --json",
      sourceCommand: "/readiness --json",
      phase: "M-1",
      version: "0.1.0",
      versionIdentity: {
        scope: "m1-chat-release-contract",
        releaseVersion: "0.1.0",
        packageVersionsSynced: false,
        packageVersionMarker: "0.0.1",
        note: "0.1.0 is the M-1 release identity; workspace package versions remain pre-baseline until the deferred version-sync slice."
      },
      status: "needs-action",
      coverage: {
        total: 9,
        versioned: 9,
        ready: 5,
        available: 1,
        needsAction: 3,
        missingDefinitions: 0,
        missingRouteGroups: 0
      },
      missingDefinitions: [],
      missingRouteGroups: [],
      safety: {
        auditOnly: true,
        deterministic: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsedComponents.componentRoutes).toMatchObject({
      status: "needs-action",
      wiringStatus: "wired",
      sessionStatus: "needs-action",
      wiring: {
        wired: 9,
        missing: 0,
        total: 9,
        allWired: true
      },
      sessionReadiness: {
        ready: 5,
        available: 1,
        needsAction: 3,
        blockers: ["setup-onboarding", "context-workflow", "session-handoff"]
      },
      bridgeCoverage: {
        status: "complete",
        expected: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        present: CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS.length,
        missing: 0,
        expectedCommands: [...CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS],
        missingCommands: []
      }
    });
    expect(parsedComponents.componentRoutes.releaseManifest).toEqual(
      parsedReadiness.readiness.routeCoverage.releaseManifest
    );
    expect(parsedComponents.componentRoutes.releaseManifest.components.map((component) => component.id)).toEqual(
      parsedComponents.componentRoutes.groups.map((group) => group.id)
    );
    expect(parsedComponents.componentRoutes.groups.every((group) => {
      return group.release.phase === "M-1"
        && group.release.releaseLabel === "omega-chat-terminal-baseline/m1-r0"
        && group.release.releaseVersionId === "m1-r0"
        && group.release.componentVersionId === `omega-chat.${group.id}@m1-r0`
        && group.release.version === "0.1.0"
        && group.release.versionIdentity.releaseVersion === "0.1.0"
        && group.release.safety.deterministic === true
        && group.release.safety.runsCommands === false
        && group.release.status === group.status
        && group.release.ownerRoute === "/components --json"
        && group.release.id === group.id
        && group.release.label === group.label
        && group.release.wired === group.wired
        && group.release.summary.length > 0;
    })).toBe(true);
    const releaseComponents = new Map(
      parsedComponents.componentRoutes.releaseManifest.components.map((component) => [component.id, component])
    );
    for (const id of M1_R0_RELEASE_COMPONENT_IDS) {
      expect(releaseComponents.get(id)).toMatchObject({
        id,
        releaseLabel: "omega-chat-terminal-baseline/m1-r0",
        releaseVersionId: "m1-r0",
        componentVersionId: `omega-chat.${id}@m1-r0`,
        phase: "M-1",
        version: "0.1.0",
        versionIdentity: {
          scope: "m1-chat-release-contract",
          releaseVersion: "0.1.0",
          packageVersionsSynced: false,
          packageVersionMarker: "0.0.1",
          note: "0.1.0 is the M-1 release identity; workspace package versions remain pre-baseline until the deferred version-sync slice."
        },
        safety: {
          auditOnly: true,
          deterministic: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      });
    }
  });

  it("exposes the M-1 release status directly through /release aliases", async () => {
    const out = capture();
    let builds = 0;
    let artifactInspections = 0;
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: false,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 0,
      historyMessages: 0,
      userTurns: 0,
      backgroundTasks: { running: 0, done: 0, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false
    });
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createM1ReleaseSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => {
        builds += 1;
        return readiness;
      },
      inspectReleaseRun: () => {
        artifactInspections += 1;
        return releaseRunArtifactInspectionFixture();
      }
    }));

    await expect(registry.dispatch("/release --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release matrix --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release deployment --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/ship", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/m1-release --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release run --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release evidence --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release package --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release package", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release notes --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release notes", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release-status bogus --json", undefined)).resolves.toBe(true);

    const releaseLines = out.text().split("\n").filter((line) => line.startsWith("{\"release\":"));
    expect(releaseLines).toHaveLength(2);
    const releaseLine = releaseLines[0];
    expect(releaseLine).toBeDefined();
    const parsed = JSON.parse(releaseLine!) as {
      release: {
        protocol: string;
        command: string;
        aliases: string[];
        releaseLabel: string;
        releaseVersionId: string;
        phase: string;
        version: string;
        versionIdentity: {
          scope: string;
          releaseVersion: string;
          packageVersionsSynced: boolean;
          packageVersionMarker: string;
          note: string;
        };
        status: string;
        sourceCommands: string[];
        gates: {
          readiness: { status: string; ok: boolean; requiredReady: number; requiredTotal: number; command: string };
          components: { status: string; manifestStatus: string; ready: number; available: number; needsAction: number; command: string };
          acceptance: { status: string; preflightStatus: string; readyOrAvailable: number; total: number; remaining: number; commandQueueMode: string; command: string };
        };
        components: { protocol: string; releaseLabel: string; coverage: { total: number; versioned: number; needsAction: number } };
        bridgeCoverage: { protocol: string; status: string; expected: number; present: number; missing: number; missingCommands: string[] };
        requiredChecks: { remaining: number };
        acceptance: { remaining: number };
        blockers: { checks: string[]; acceptanceSteps: string[] };
        commandQueue: { mode: string; commands: string[] };
        slashCommandCoverage: {
          protocol: string;
          releaseRequirement: string;
          status: string;
          modelBackedReceiptValidation: {
            protocol: string;
            releaseGate: string;
            sourceCommand: string;
            status: string;
            commands: number;
            scenarios: number;
            protocols: string[];
            requiredProtocols: string[];
            missingProtocols: string[];
          };
          commandRegistration: { status: string; expected: number; registered: number; missing: number; missingCommands: string[] };
          focusedTests: { status: string; totalComponents: number; readyComponents: number; needsActionComponents: number };
          coverage: { registrationReady: boolean; testsReady: boolean; receiptValidationReady: boolean; releaseReady: boolean };
          next: string[];
        };
        featureProofMatrix: {
          protocol: string;
          command: string;
          aliases: string[];
          status: string;
          totals: {
            components: number;
            ready: number;
            available: number;
            needsAction: number;
            slashExpected: number;
            slashRegistered: number;
            slashMissing: number;
            focusedTestFiles: number;
          };
          rows: Array<{
            id: string;
            status: string;
            commandCoverage: { expected: number; registered: number; missing: number; missingCommands: string[] };
            focusedTests: { status: string; testFiles: string[] };
            next: string[];
          }>;
          safety: { receiptOnly: boolean; commandOnly: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        deploymentReadiness: {
          protocol: string;
          releaseGate: string;
          status: string;
          summary: string;
          totals: { gates: number; ready: number; partial: number; needsAction: number };
          gates: Array<{
            id: string;
            label: string;
            status: string;
            requirement: string;
            evidence: string[];
            missing: string[];
            command: string;
            next: string[];
          }>;
          screenshotScenes: string[];
          next: string[];
          safety: { receiptOnly: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; startsOAuth: boolean; opensBrowser: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        verification: {
          protocol: string;
          source: string;
          verificationCatalog: string;
          acceptanceStepCount: number;
          evidenceCommands: string[];
          expectedEvidence: string[];
          passCriteria: string[];
          commandQueue: { command: string; path: string; mode: string; commands: string[] };
          safety: { receiptOnly: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        acceptanceExecution: {
          protocol: string;
          source: string;
          status: string;
          proofMode: string;
          preflightStatus: string;
          preflightReadyOrAvailable: number;
          executedSteps: number;
          notRunSteps: number;
          totalSteps: number;
          commandQueue: { command: string; path: string; mode: string; commands: string[] };
          next: string[];
          summary: string;
          safety: { receiptOnly: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        safety: { auditOnly: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        next: string[];
        summary: string;
      };
    };
    expect(parsed.release).toMatchObject({
      protocol: "omega-chat-m1-release/v0",
      command: "/release --json",
      aliases: ["/ship --json", "/m1-release --json", "/release-status --json"],
      releaseLabel: "omega-chat-terminal-baseline/m1-r0",
      releaseVersionId: "m1-r0",
      phase: "M-1",
      version: "0.1.0",
      versionIdentity: {
        scope: "m1-chat-release-contract",
        releaseVersion: "0.1.0",
        packageVersionsSynced: false,
        packageVersionMarker: "0.0.1",
        note: "0.1.0 is the M-1 release identity; workspace package versions remain pre-baseline until the deferred version-sync slice."
      },
      status: "blocked",
      sourceCommands: ["/readiness --json", "/components --json", "/framework --json", "/progress --json", "/blockers --json"],
      gates: {
        readiness: { status: "blocked", ok: false, requiredReady: 7, requiredTotal: 10, command: "/readiness --json" },
        components: { status: "blocked", manifestStatus: "needs-action", ready: 5, available: 1, needsAction: 3, command: "/components --json" },
        acceptance: { status: "blocked", preflightStatus: "needs-action", readyOrAvailable: 2, total: 6, remaining: 4, commandQueueMode: "blockers", command: "/progress --json" }
      },
      components: {
        protocol: "omega-chat-m1-component-release-manifest/v0",
        releaseLabel: "omega-chat-terminal-baseline/m1-r0",
        coverage: { total: 9, versioned: 9, needsAction: 3 }
      },
      bridgeCoverage: expect.objectContaining(RELEASE_BRIDGE_COVERAGE),
      requiredChecks: { remaining: 3 },
      acceptance: { remaining: 4 },
      blockers: {
        checks: ["setup", "context", "handoff"],
        acceptanceSteps: ["setup-dry-run-apply", "inspect-organs", "first-coding-task", "handoff"]
      },
      commandQueue: { mode: "blockers" },
      slashCommandCoverage: {
        protocol: "omega-chat-m1-slash-command-coverage/v0",
        releaseRequirement: "REL2 every slash command tested",
        status: "ready",
        modelBackedReceiptValidation: {
          protocol: "omega-chat-slash-command-execution-coverage/v0",
          releaseGate: "REL2-slash-command-execution",
          sourceCommand: "/commands --all --json",
          status: "ready",
          protocols: expect.arrayContaining([...MODEL_BACKED_RECEIPT_PROTOCOLS]),
          requiredProtocols: [...MODEL_BACKED_RECEIPT_PROTOCOLS],
          missingProtocols: []
        },
        commandRegistration: {
          status: "ready",
          missing: 0,
          missingCommands: []
        },
        focusedTests: {
          status: "ready",
          needsActionComponents: 0
        },
        coverage: {
          registrationReady: true,
          testsReady: true,
          receiptValidationReady: true,
          releaseReady: true
        },
        next: ["/release run --json", "/release checklist --json", "/components --json"]
      },
      featureProofMatrix: {
        protocol: "omega-chat-m1-feature-proof-matrix/v0",
        command: "/release matrix --json",
        aliases: ["/release proof-matrix --json", "/release features --json", "/release feature-matrix --json"],
        status: "needs-action",
        totals: {
          components: 9,
          ready: 5,
          available: 1,
          needsAction: 3,
          slashMissing: 0
        },
        rows: expect.arrayContaining([
          expect.objectContaining({
            id: "setup-onboarding",
            status: "needs-action",
            commandCoverage: expect.objectContaining({ missing: 0 }),
            focusedTests: expect.objectContaining({ status: "ready" }),
            next: expect.arrayContaining(["/setup next --json"])
          }),
          expect.objectContaining({
            id: "command-orientation",
            status: "ready",
            commandCoverage: expect.objectContaining({ missing: 0 }),
            focusedTests: expect.objectContaining({
              testFiles: expect.arrayContaining(["packages/cli/src/chat/command-palette.test.ts"])
            })
          })
        ]),
        safety: {
          receiptOnly: true,
          commandOnly: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      deploymentReadiness: {
        protocol: "omega-chat-deployment-readiness/v0",
        releaseGate: "phase-16-deployment-readiness",
        status: "needs-action",
        totals: { gates: 6, ready: 0, partial: 2, needsAction: 4 },
        gates: expect.arrayContaining([
          expect.objectContaining({
            id: "REL1",
            status: "partial",
            command: "/release matrix --json"
          }),
          expect.objectContaining({
            id: "REL2",
            status: "partial",
            command: "/commands --all --json"
          }),
          expect.objectContaining({
            id: "REL3",
            status: "needs-action",
            command: "/connect --json",
            missing: expect.arrayContaining(["WhatsApp Business/Cloud or gateway path with safe credential flow"])
          }),
          expect.objectContaining({
            id: "REL4",
            status: "needs-action",
            command: "/dogfood --json"
          }),
          expect.objectContaining({
            id: "REL5",
            status: "needs-action",
            command: "omega doctor --json"
          }),
          expect.objectContaining({
            id: "REL6",
            status: "needs-action",
            command: "/dogfood --json"
          })
        ]),
        screenshotScenes: expect.arrayContaining([
          "onboarding setup wizard",
          "slash menu and command preview",
          "society/elastic execution",
          "first successful real task"
        ]),
        next: expect.arrayContaining(["/release matrix --json", "/commands --all --json", "/connect --json", "/dogfood --json", "omega doctor --json"]),
        safety: {
          receiptOnly: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          startsOAuth: false,
          opensBrowser: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      verification: {
        protocol: "omega-chat-m1-release-verification/v0",
        source: "readiness.acceptanceRun.steps[].verification",
        verificationCatalog: "chat/m1-acceptance-verification.ts",
        acceptanceStepCount: 6,
        evidenceCommands: expect.arrayContaining([
          ...SETUP_PROOF_EVIDENCE_COMMANDS,
          ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
          "/readiness --json",
          "/copy-context --json",
          "/release --json",
          "/release run --json",
          "/release evidence --json",
          "/handoff --json"
        ]),
        expectedEvidence: expect.arrayContaining([
          ...SETUP_PROOF_EXPECTED_EVIDENCE,
          "tool/MCP/platform inspection receipts for /platforms, /platforms --parity, /mcp, /mcp list, /resources, /prompts, /prompts registry, /apps, /plugins, /skills, /hooks, and /ide default to command-only/no-live-probe evidence",
          "omega-chat-m1-release/v0 embeds omega-chat-m1-release-verification/v0 proof block",
          "omega-chat-m1-release-run/v0 persists an omega-chat-m1-release-run-artifact/v0 workspace artifact",
          "omega-chat-m1-release-run-artifact-inspection/v0 inspects persisted release-run artifacts without raw child output",
          `omega-chat-m1-release-handoff-package/v0 at release.handoffPackage lists first-release packageCommands: ${RELEASE_HANDOFF_PACKAGE_COMMANDS.join(", ")}`,
          "omega-chat-handoff/v0 includes resume command and M-1 acceptance guide metadata"
        ]),
        passCriteria: expect.arrayContaining([
          "dry-run succeeds before apply",
          "default tool/MCP/platform inspection does not live-probe; MCP resource/prompt reads require explicit --live or --probe",
          "release verification proof block carries evidence, expected evidence, pass criteria, command queue, and receipt-only safety",
          "release run persists a deterministic artifact and release evidence inspects it without rerunning commands",
          `release.handoffPackage names ${RELEASE_HANDOFF_PACKAGE_COMMANDS_GRAMMAR} as first-release acceptance proof commands`,
          "handoff commands do not read secrets or start a model turn"
        ]),
        commandQueue: {
          command: "/readiness --json",
          path: "readiness.acceptanceRun.commandQueue",
          mode: "blockers"
        },
        safety: {
          receiptOnly: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      acceptanceExecution: {
        protocol: "omega-chat-m1-release-acceptance-execution/v0",
        source: "readiness.acceptanceRun.steps",
        status: "not-run",
        proofMode: "receipt-only-preflight",
        preflightStatus: "needs-action",
        preflightReadyOrAvailable: 2,
        executedSteps: 0,
        notRunSteps: 6,
        totalSteps: 6,
        commandQueue: {
          command: "/readiness --json",
          path: "readiness.acceptanceRun.commandQueue",
          mode: "blockers"
        },
        next: expect.arrayContaining(["/blockers --json", "/progress --json"]),
        summary: "Acceptance preflight is blocked; resolve blockers before runbook execution.",
        safety: {
          receiptOnly: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      handoffPackage: {
        protocol: "omega-chat-m1-release-handoff-package/v0",
        command: "/release --json",
        status: "blocked",
        source: "release.handoffPackage + release.verification + readiness.acceptanceRun.commandQueue + handoff receipts",
        sourceCommands: RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
        proofCommands: RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
        packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
        gates: { readiness: "blocked", components: "blocked", acceptance: "blocked" },
        commandQueue: {
          command: "/readiness --json",
          path: "readiness.acceptanceRun.commandQueue",
          mode: "blockers"
        },
        next: expect.arrayContaining(["/blockers --json", "/progress --json"]),
        summary: "Resolve release blockers before packaging handoff evidence.",
        safety: {
          receiptOnly: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      safety: {
        auditOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.release.slashCommandCoverage.modelBackedReceiptValidation.commands).toBeGreaterThan(4);
    expect(parsed.release.slashCommandCoverage.modelBackedReceiptValidation.scenarios).toBeGreaterThan(5);
    expect(parsed.release.next).toEqual(expect.arrayContaining(["/blockers --json", "/progress --json"]));
    expect(parsed.release.summary).toContain("before M-1.R0 release");
    expect(out.text()).toContain("M-1 release:");
    expect(out.text()).toContain("omega-chat-terminal-baseline/m1-r0");
    expect(out.text()).toContain("version scope  m1-chat-release-contract · packages synced=false · marker=0.0.1");
    expect(out.text()).toContain("acceptance run not-run · receipt-only-preflight · preflight=needs-action");
    expect(out.text()).toContain("gates          readiness=blocked · components=blocked · acceptance=blocked");
    expect(out.text()).toContain("slash cmds     ready · registered");
    expect(out.text()).toContain("receipts ready");
    expect(out.text()).toContain("matrix         needs-action · 5/9 ready · 1 available · 3 needs action · /release matrix --json");
    expect(out.text()).toContain("deployment     needs-action | 0/6 ready | 2 partial | 4 needs action | next /release matrix --json");
    expect(out.text()).toContain("verification   ");
    expect(out.text()).toContain(`package        release.handoffPackage blocked · ${RELEASE_HANDOFF_PACKAGE_COMMANDS.join(" -> ")}`);
    expect(out.text()).toContain("chat/m1-acceptance-verification.ts");
    const releaseRunLine = out.text().split("\n").find((line) => line.startsWith("{\"releaseRun\":"));
    expect(releaseRunLine).toBeDefined();
    const parsedReleaseRun = JSON.parse(releaseRunLine!) as {
      releaseRun: {
        protocol: string;
        command: string;
        status: string;
        proofMode: string;
        executionStatus: string;
        preflightStatus: string;
        commandQueue: { mode: string; commands: string[] };
        counts: { totalCommands: number; eligibleCommands: number; skippedCommands: number; executedCommands: number };
        eligibleCommands: Array<{ command: string; disposition: string; kind: string; execution: string }>;
        skippedCommands: Array<{ command: string; disposition: string; kind: string; reason: string; execution: string }>;
        safety: { receiptOnly: boolean; runsCommands: boolean; dispatchesSlashCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
      };
    };
    expect(parsedReleaseRun.releaseRun).toMatchObject({
      protocol: "omega-chat-m1-release-run/v0",
      command: "/release run --json",
      status: "blocked",
      proofMode: "safe-default-dry-run",
      executionStatus: "not-run",
      preflightStatus: "needs-action",
      commandQueue: {
        mode: "blockers",
        commands: expect.arrayContaining(["/setup status --json", "/setup next --json", "/setup bootstrap --write --yes --json", "/handoff next --json"])
      },
      counts: {
        totalCommands: 6,
        eligibleCommands: 6,
        skippedCommands: 0,
        executedCommands: 0
      },
      eligibleCommands: expect.arrayContaining([
        expect.objectContaining({
          command: "/setup status --json",
          disposition: "eligible",
          kind: "chat-command-only",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/setup next --json",
          disposition: "eligible",
          kind: "chat-command-only",
          execution: "not-run"
        })
      ]),
      skippedCommands: [],
      safety: {
        receiptOnly: true,
        runsCommands: false,
        dispatchesSlashCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    const artifactLine = out.text().split("\n").find((line) => line.startsWith("{\"releaseRunArtifact\":"));
    expect(artifactLine).toBeDefined();
    expect(JSON.parse(artifactLine!) as unknown).toEqual({
      releaseRunArtifact: expect.objectContaining({
        protocol: "omega-chat-m1-release-run-artifact-inspection/v0",
        command: "/release evidence --json",
        status: "found",
        sourceCommand: "/release run --json",
        contentIncluded: false,
        artifact: expect.objectContaining({
          path: ".omega/chat-release-runs/m1-r0/project--session-a.json",
          sha256: "artifact-sha"
        }),
        releaseRun: expect.objectContaining({
          protocol: "omega-chat-m1-release-run/v0",
          status: "planned",
          evidence: expect.objectContaining({ outputContentIncluded: false })
        })
      })
    });
    const errorLine = out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/release-status",
        reason: "invalid-arguments",
        valid: ["--json", "matrix --json", "proof-matrix --json", "features --json", "deployment --json", "deploy --json", "deployment-readiness --json", "phase16 --json", "checklist --json", "ship-checklist --json", "runbook --json", "run --json", "evidence --json", "artifact --json", "proof --json", "last-run --json", "package --json", "handoff-package --json", "bundle --json", "package-proof --json", "handoff-proof --json", "package-run --json", "package-evidence --json", "handoff-evidence --json", "package-artifact --json", "notes --json", "release-notes --json", "manifest --json"]
      })
    });
    const matrixLine = out.text().split("\n").find((line) => line.startsWith("{\"releaseFeatureMatrix\":"));
    expect(matrixLine).toBeDefined();
    expect(JSON.parse(matrixLine!) as unknown).toEqual({
      releaseFeatureMatrix: expect.objectContaining({
        protocol: "omega-chat-m1-feature-proof-matrix/v0",
        command: "/release matrix --json",
        status: "needs-action",
        totals: expect.objectContaining({
          components: 9,
          ready: 5,
          available: 1,
          needsAction: 3,
          slashMissing: 0
        }),
        rows: expect.arrayContaining([
          expect.objectContaining({
            id: "session-handoff",
            status: "needs-action",
            next: expect.arrayContaining(["/handoff next --json"])
          })
        ]),
        safety: expect.objectContaining({
          receiptOnly: true,
          commandOnly: true,
          runsCommands: false,
          modelTurn: false
        })
      })
    });
    const deploymentLine = out.text().split("\n").find((line) => line.startsWith("{\"deploymentReadiness\":"));
    expect(deploymentLine).toBeDefined();
    expect(JSON.parse(deploymentLine!) as unknown).toEqual({
      deploymentReadiness: expect.objectContaining({
        protocol: "omega-chat-deployment-readiness/v0",
        releaseGate: "phase-16-deployment-readiness",
        status: "needs-action",
        totals: { gates: 6, ready: 0, partial: 2, needsAction: 4 },
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "REL3", status: "needs-action", command: "/connect --json" }),
          expect.objectContaining({ id: "REL6", status: "needs-action", command: "/dogfood --json" })
        ]),
        safety: expect.objectContaining({
          receiptOnly: true,
          runsCommands: false,
          startsOAuth: false,
          opensBrowser: false,
          modelTurn: false
        })
      })
    });
    const packageLine = out.text().split("\n").find((line) => line.startsWith("{\"releasePackage\":"));
    expect(packageLine).toBeDefined();
    expect(JSON.parse(packageLine!) as unknown).toEqual({
      releasePackage: expect.objectContaining({
        protocol: "omega-chat-m1-release-package/v0",
        command: "/release package --json",
        status: "blocked",
        release: expect.objectContaining({
          bridgeCoverage: expect.objectContaining(RELEASE_BRIDGE_COVERAGE)
        }),
        releaseRunArtifact: expect.objectContaining({
          command: "/release evidence --json",
          status: "found",
          childReceiptCount: 0,
          handledCommandCount: 0
        }),
        manualWork: {
          protocol: "omega-chat-m1-release-manual-work/v0",
          source: "releaseRun.commandQueue + releaseRun.evidence.skippedByKind",
          command: "/release package --json",
          count: 0,
          skippedByKind: [],
          commands: [],
          summary: "No manual or skipped release-run commands remain classified.",
          safety: {
            executedInReceipt: false,
            runsCommands: false,
            writes: false,
            startsServer: false,
            readsSecrets: false,
            liveNetwork: false,
            modelTurn: false
          }
        },
        packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
        proofCommands: RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
        finalSequence: {
          protocol: "omega-chat-m1-release-package-sequence/v0",
          mode: "release-proof-to-handoff",
          status: "blocked",
          commands: RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS,
          proofCommands: ["/release run --json", "/release evidence --json", "/release package --json"],
          packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
          afterRunProofCommand: "/release package --json",
          runnerDisposition: "after-run-proof",
          guidance: "Resolve release blockers, then run the full proof-to-handoff sequence.",
          safety: {
            runsCommands: false,
            writes: false,
            startsServer: false,
            readsSecrets: false,
            liveNetwork: false,
            modelTurn: false
          }
        },
        safety: expect.objectContaining({
          readOnly: true,
          runsCommands: false,
          writes: false,
          outputContentIncluded: false
        })
      })
    });
      expect(out.text()).toContain(`sequence       ${RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS.join(" -> ")}`);
      const releaseNotesLine = out.text().split("\n").find((line) => line.startsWith("{\"releaseNotes\":"));
      expect(releaseNotesLine).toBeDefined();
      expect(JSON.parse(releaseNotesLine!) as unknown).toEqual({
        releaseNotes: expect.objectContaining({
          protocol: "omega-chat-m1-release-notes/v0",
          command: "/release notes --json",
          aliases: ["/ship notes --json", "/m1-release notes --json", "/release-status notes --json", "/release-notes --json"],
          sourceCommands: [
            "/release --json",
            "/release evidence --json",
            "/release package --json",
            "/release package-proof --json",
            "/release package-evidence --json",
            "/components --json",
            "/handoff --json"
          ],
          releaseLabel: "omega-chat-terminal-baseline/m1-r0",
          releaseVersionId: "m1-r0",
          status: "blocked",
          components: expect.objectContaining({
            protocol: "omega-chat-m1-component-release-manifest/v0",
            coverage: expect.objectContaining({ total: 9, versioned: 9 }),
            componentVersionIds: expect.arrayContaining(["omega-chat.society-team@m1-r0"])
          }),
          bridgeCoverage: expect.objectContaining(RELEASE_BRIDGE_COVERAGE),
          proof: expect.objectContaining({
          command: "/release evidence --json",
          artifactStatus: "found",
          artifactPath: ".omega/chat-release-runs/m1-r0/project--session-a.json",
            artifactSha256: "artifact-sha",
            receiptSha256: "receipt-sha",
            eligibleCommands: 1,
            executedCommands: 0,
            outputContentIncluded: false
          }),
          package: expect.objectContaining({
            command: "/release package --json",
            status: "blocked",
            packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
            finalSequence: expect.objectContaining({
              protocol: "omega-chat-m1-release-package-sequence/v0",
              commands: RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS
            })
          }),
          packageProof: {
            command: "/release package-evidence --json",
            sourceCommand: "/release package-proof --json",
            artifactStatus: "missing",
            artifactPath: ".omega/chat-release-package-proofs/m1-r0/<project>--<session>.json"
          },
          highlights: expect.arrayContaining([
            "No persisted package-proof artifact is available yet; run /release package-proof --json then /release package-evidence --json."
          ]),
          safety: {
            readOnly: true,
            runsCommands: false,
            writes: false,
            startsServer: false,
            readsSecrets: false,
            liveNetwork: false,
            modelTurn: false,
            outputContentIncluded: false
          }
        })
      });
      expect(out.text()).toContain("M-1 release notes:");
      expect(out.text()).toContain("receipt        omega-chat-m1-release-notes/v0");
      expect(out.text()).toContain("bridge         complete · 21/21 present · 0 missing");
      expect(out.text()).toContain("package proof  missing");
      expect(builds).toBe(10);
      expect(artifactInspections).toBe(8);
    });

  it("exposes local release notes directly through /release-notes", async () => {
    const out = capture();
    let builds = 0;
    let releaseArtifactInspections = 0;
    let packageProofInspections = 0;
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: true,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 1,
      historyMessages: 2,
      userTurns: 1,
      backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false,
      setupPolicy: COMPLETED_SETUP_POLICY
    });
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createM1ReleaseNotesSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => {
        builds += 1;
        return readiness;
      },
      inspectReleaseRun: () => {
        releaseArtifactInspections += 1;
        return readyReleaseRunArtifactInspectionFixture();
      },
      inspectReleasePackageProof: () => {
        packageProofInspections += 1;
        return packageProofArtifactInspectionFixture();
      }
    }));

    await expect(registry.dispatch("/release-notes --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release-notes", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release-notes latest --json", undefined)).resolves.toBe(true);

    const releaseNotesLine = out.text().split("\n").find((line) => line.startsWith("{\"releaseNotes\":"));
    expect(releaseNotesLine).toBeDefined();
    expect(JSON.parse(releaseNotesLine!) as unknown).toEqual({
      releaseNotes: expect.objectContaining({
        protocol: "omega-chat-m1-release-notes/v0",
        command: "/release notes --json",
        aliases: ["/ship notes --json", "/m1-release notes --json", "/release-status notes --json", "/release-notes --json"],
        status: "ready",
        proof: expect.objectContaining({
          command: "/release evidence --json",
          artifactStatus: "found"
        }),
        packageProof: expect.objectContaining({
          command: "/release package-evidence --json",
          artifactStatus: "found",
          proofStatus: "executed"
        }),
        safety: expect.objectContaining({
          runsCommands: false,
          writes: false,
          outputContentIncluded: false
        })
      })
    });
    expect(out.text()).toContain("M-1 release notes:");
    expect(out.text()).toContain("receipt        omega-chat-m1-release-notes/v0");
    const errorLine = out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/release-notes",
        reason: "invalid-arguments",
        valid: ["--json"],
        examples: ["/release-notes --json", "/release notes --json"]
      })
    });
    expect(builds).toBe(2);
    expect(releaseArtifactInspections).toBe(2);
    expect(packageProofInspections).toBe(2);
  });

  it("exposes a read-only release checklist over existing proof artifacts", async () => {
    const out = capture();
    let builds = 0;
    let releaseArtifactInspections = 0;
    let packageProofInspections = 0;
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: true,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 1,
      historyMessages: 2,
      userTurns: 1,
      backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false,
      setupPolicy: COMPLETED_SETUP_POLICY
    });
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createM1ReleaseSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => {
        builds += 1;
        return readiness;
      },
      inspectReleaseRun: () => {
        releaseArtifactInspections += 1;
        return readyReleaseRunArtifactInspectionFixture();
      },
      inspectReleasePackageProof: () => {
        packageProofInspections += 1;
        return packageProofArtifactInspectionFixture();
      }
    }));

    await expect(registry.dispatch("/release checklist --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release checklist", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/ship runbook --json", undefined)).resolves.toBe(true);

    const checklistLine = out.text().split("\n").find((line) => line.startsWith("{\"releaseChecklist\":"));
    expect(checklistLine).toBeDefined();
    expect(JSON.parse(checklistLine!) as unknown).toEqual({
      releaseChecklist: expect.objectContaining({
        protocol: "omega-chat-m1-release-checklist/v0",
        command: "/release checklist --json",
        aliases: ["/ship checklist --json", "/m1-release checklist --json", "/release-status checklist --json"],
        sourceCommands: [
          "/release --json",
          "/release checklist --json",
          "/release matrix --json",
          "/release deployment --json",
          "/release run --json",
          "/release evidence --json",
          "/release package --json",
          "/release package-proof --json",
          "/release package-evidence --json",
          "/release notes --json",
          "/copy-context --json",
          "/handoff --json",
          "/sessions --json"
        ],
        releaseLabel: "omega-chat-terminal-baseline/m1-r0",
        releaseVersionId: "m1-r0",
        status: "ready",
        release: expect.objectContaining({
          command: "/release --json",
          status: "ready",
          candidateStatus: "ready",
          proofGateStatus: "ready",
          bridgeCoverage: expect.objectContaining(RELEASE_BRIDGE_COVERAGE)
        }),
        releaseRun: expect.objectContaining({
          command: "/release run --json",
          evidenceCommand: "/release evidence --json",
          artifactStatus: "found",
          proofGateReady: true,
          eligibleCommands: 5,
          executedCommands: 5,
          skippedCommands: 0,
          handledCommandCount: 5,
          outputDigest: "ready-output-sha",
          outputContentIncluded: false,
          artifactPath: ".omega/chat-release-runs/m1-r0/project--session-a.json",
          artifactSha256: "artifact-sha",
          receiptSha256: "receipt-sha"
        }),
        package: expect.objectContaining({
          command: "/release package --json",
          status: "ready",
          finalSequence: expect.objectContaining({
            protocol: "omega-chat-m1-release-package-sequence/v0",
            commands: RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS
          }),
          manualWork: expect.objectContaining({
            protocol: "omega-chat-m1-release-manual-work/v0",
            count: 0
          })
        }),
        packageProof: {
          command: "/release package-proof --json",
          evidenceCommand: "/release package-evidence --json",
          artifactStatus: "found",
          proofStatus: "executed",
          executedCommands: 6,
          totalCommands: 6,
          blockedCommands: 0,
          outputDigest: "package-output-sha",
          outputContentIncluded: false,
          artifactPath: ".omega/chat-release-package-proofs/m1-r0/project--session-a.json",
          artifactSha256: "package-artifact-sha",
          receiptSha256: "package-receipt-sha"
        },
        deploymentReadiness: expect.objectContaining({
          protocol: "omega-chat-deployment-readiness/v0",
          releaseGate: "phase-16-deployment-readiness",
          status: "needs-action",
          totals: { gates: 6, ready: 0, partial: 2, needsAction: 4 },
          gates: expect.arrayContaining([
            expect.objectContaining({ id: "REL1", status: "partial" }),
            expect.objectContaining({ id: "REL2", status: "partial" }),
            expect.objectContaining({ id: "REL4", status: "needs-action", command: "/dogfood --json" }),
            expect.objectContaining({ id: "REL5", status: "needs-action", command: "omega doctor --json" })
          ])
        }),
        pmChecklist: expect.objectContaining({
          protocol: "omega-chat-m1-release-pm-checklist/v0",
          order: ["onboarding", "live-terminal-ux", "commands-actions", "component-wiring", "safety-recovery"],
          status: "ready",
          steps: [
            expect.objectContaining({ order: 1, id: "onboarding", command: "/setup next --json", status: "done" }),
            expect.objectContaining({
              order: 2,
              id: "live-terminal-ux",
              command: "/now --json",
              status: "done",
              localModules: expect.arrayContaining([
                "packages/cli/src/chat/live-terminal-ux.ts",
                "packages/cli/src/chat/active-turn-command-queue.ts",
                "packages/cli/src/chat/queue-surface.ts",
                "packages/cli/src/chat/status-surface.ts"
              ])
            }),
            expect.objectContaining({ order: 3, id: "commands-actions", command: "/actions --json", status: "done" }),
            expect.objectContaining({ order: 4, id: "component-wiring", command: "/components --json", status: "done" }),
            expect.objectContaining({ order: 5, id: "safety-recovery", command: "/permissions --json", status: "done" })
          ],
          backendBoundaries: expect.arrayContaining([
            expect.objectContaining({ id: "messaging-app-delivery", status: "receipt-only", defaultSurface: "hidden", commands: [] }),
            expect.objectContaining({ id: "cloud-backend-orchestration", status: "not-available", defaultSurface: "hidden" })
          ]),
          safety: {
            readOnly: true,
            runsCommands: false,
            writes: false,
            startsServer: false,
            readsSecrets: false,
            liveNetwork: false,
            modelTurn: false
          }
        }),
        steps: expect.arrayContaining([
          expect.objectContaining({ id: "preflight", command: "/release --json", status: "done" }),
          expect.objectContaining({ id: "release-run", command: "/release run --json", status: "done" }),
          expect.objectContaining({ id: "package-proof", command: "/release package-proof --json", status: "done" }),
          expect.objectContaining({ id: "handoff-package", command: RELEASE_HANDOFF_PACKAGE_COMMANDS.join(" -> "), status: "next" })
        ]),
        next: [...RELEASE_HANDOFF_PACKAGE_COMMANDS, "/release notes --json"],
        summary: "M-1.R0 release proof and package-proof artifacts are ready; run the final handoff package commands.",
        safety: {
          readOnly: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false,
          outputContentIncluded: false
        }
      })
    });
    expect(out.text()).toContain("M-1 release checklist:");
    expect(out.text()).toContain("receipt        omega-chat-m1-release-checklist/v0");
    expect(out.text()).toContain("status         ready");
    expect(out.text()).toContain("package proof  6/6 executed · 0 blocked · artifact=found");
    expect(out.text()).toContain("deployment     needs-action | 0/6 ready | 2 partial | 4 needs action | next /release matrix --json");
    expect(out.text()).toContain("PM checklist   ready · onboarding -> live-terminal-ux -> commands-actions -> component-wiring -> safety-recovery");
    expect(out.text()).toContain("2  live-terminal-ux   done     /now --json");
    expect(out.text()).toContain(`handoff-package    next     ${RELEASE_HANDOFF_PACKAGE_COMMANDS.join(" -> ")}`);
    expect(builds).toBe(3);
    expect(releaseArtifactInspections).toBe(3);
    expect(packageProofInspections).toBe(3);
  });

  it("executes final package-proof commands and inspects persisted package evidence", async () => {
    const out = capture();
    const dispatched: string[] = [];
    const persistedReceipts: unknown[] = [];
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: true,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 1,
      historyMessages: 2,
      userTurns: 1,
      backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false,
      setupPolicy: COMPLETED_SETUP_POLICY
    });
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createM1ReleaseSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => readiness,
      inspectReleaseRun: () => readyReleaseRunArtifactInspectionFixture(),
      runReleaseCommand: async (command) => {
        dispatched.push(command);
        return {
          handled: true,
          modelTurnRequested: false,
          output: packageProofCommandOutput(command)
        };
      },
      persistReleasePackageProof: async ({ receipt }) => {
        persistedReceipts.push(receipt);
        return {
          protocol: "omega-chat-m1-release-package-proof-persistence/v0",
          status: "persisted",
          attemptedWrite: true,
          writes: true,
          deterministic: true,
          jsonFriendly: true,
          contentIncluded: false,
          artifact: {
            protocol: "omega-chat-m1-release-package-proof-artifact-ref/v0",
            kind: "workspace-json-file",
            path: ".omega/chat-release-package-proofs/m1-r0/project--session-a.json",
            absolutePath: "/tmp/project/.omega/chat-release-package-proofs/m1-r0/project--session-a.json",
            sha256: "package-artifact-sha",
            bytes: 1234,
            receiptSha256: "package-receipt-sha"
          }
        };
      },
      inspectReleasePackageProof: () => packageProofArtifactInspectionFixture()
    }));

      await expect(registry.dispatch("/release package-proof --json", undefined)).resolves.toBe(true);
      await expect(registry.dispatch("/release package-evidence --json", undefined)).resolves.toBe(true);
      await expect(registry.dispatch("/release notes --json", undefined)).resolves.toBe(true);

    expect(dispatched).toEqual(RELEASE_PACKAGE_HANDOFF_PROOF_COMMANDS);
    expect(persistedReceipts).toHaveLength(1);
    const packageProofLine = out.text().split("\n").find((line) => line.startsWith("{\"releasePackageProof\":"));
    expect(packageProofLine).toBeDefined();
    expect(JSON.parse(packageProofLine!) as unknown).toEqual({
      releasePackageProof: expect.objectContaining({
        protocol: "omega-chat-m1-release-package-proof/v0",
        command: "/release package-proof --json",
        aliases: ["/release handoff-proof --json", "/release package-run --json"],
        sourceCommand: "/release package --json",
        status: "executed",
        proofMode: "handoff-package-dispatch",
        releasePackageStatus: "ready",
        releaseRunArtifactStatus: "found",
        commandQueue: {
          mode: "handoff-package",
          commands: RELEASE_PACKAGE_HANDOFF_PROOF_COMMANDS
        },
        counts: {
          totalCommands: 6,
          executedCommands: 6,
          blockedCommands: 0
        },
        evidence: expect.objectContaining({
          protocol: "omega-chat-m1-release-package-proof-evidence/v0",
          childReceiptCount: 6,
          childRecordCount: 6,
          handledCommandCount: 6,
          modelTurnRequestedCount: 0,
          outputContentIncluded: false,
          compactedRecords: true,
          protocols: ["omega-chat-m1-release-package/v0", "omega-chat-copy/v0", "omega-chat-handoff/v0", "omega-chat-sessions/v0", "omega-chat-channels/v0", "omega-chat-notifications/v0"],
          recordKeys: RELEASE_HANDOFF_PACKAGE_RECORD_KEYS
        }),
        manualWork: expect.objectContaining({
          protocol: "omega-chat-m1-release-manual-work-ref/v0",
          source: "releasePackage.manualWork",
          command: "/release package-proof --json",
          sourceCommand: "/release package --json",
          evidenceCommand: "/release evidence --json",
          releaseRunArtifact: expect.objectContaining({
            command: "/release evidence --json",
            status: "found",
            path: ".omega/chat-release-runs/m1-r0/project--session-a.json",
            outputDigest: "ready-output-sha"
          }),
          count: 0,
          skippedByKind: [],
          commandCount: 0,
          safety: expect.objectContaining({
            outputContentIncluded: false
          })
        }),
        persistence: expect.objectContaining({
          protocol: "omega-chat-m1-release-package-proof-persistence/v0",
          status: "persisted",
          artifact: expect.objectContaining({
            protocol: "omega-chat-m1-release-package-proof-artifact-ref/v0",
            path: ".omega/chat-release-package-proofs/m1-r0/project--session-a.json"
          })
        }),
        safety: expect.objectContaining({
          receiptOnly: true,
          runsCommands: true,
          dispatchesSlashCommands: true,
          writes: true,
          clipboardSideEffect: true,
          outputContentIncluded: false
        })
      })
    });

      const packageArtifactLine = out.text().split("\n").find((line) => line.startsWith("{\"releasePackageProofArtifact\":"));
      expect(packageArtifactLine).toBeDefined();
      expect(JSON.parse(packageArtifactLine!) as unknown).toEqual({
        releasePackageProofArtifact: expect.objectContaining({
          protocol: "omega-chat-m1-release-package-proof-artifact-inspection/v0",
          command: "/release package-evidence --json",
          sourceCommand: "/release package-proof --json",
          status: "found",
          artifact: expect.objectContaining({
            protocol: "omega-chat-m1-release-package-proof-artifact-ref/v0",
            path: ".omega/chat-release-package-proofs/m1-r0/project--session-a.json"
          }),
          contentIncluded: false,
          packageProof: expect.objectContaining({
            protocol: "omega-chat-m1-release-package-proof/v0",
            command: "/release package-proof --json",
            status: "executed",
            proofMode: "handoff-package-dispatch",
            evidence: expect.objectContaining({
              outputContentIncluded: false,
              compactedRecords: true
            }),
            manualWork: expect.objectContaining({
              protocol: "omega-chat-m1-release-manual-work-ref/v0",
              count: 1,
              skippedByKind: [{ kind: "clipboard-side-effect", count: 1 }],
              commandCount: 1,
              releaseRunArtifact: expect.objectContaining({
                command: "/release evidence --json",
                status: "found",
                path: ".omega/chat-release-runs/m1-r0/project--session-a.json"
              }),
              safety: expect.objectContaining({
                outputContentIncluded: false
              })
            })
          }),
          safety: expect.objectContaining({
            readOnly: true,
            writes: false,
            outputContentIncluded: false
          })
        })
      });
      const releaseNotesLine = out.text().split("\n").find((line) => line.startsWith("{\"releaseNotes\":"));
      expect(releaseNotesLine).toBeDefined();
      expect(JSON.parse(releaseNotesLine!) as unknown).toEqual({
        releaseNotes: expect.objectContaining({
          protocol: "omega-chat-m1-release-notes/v0",
          sourceCommands: [
            "/release --json",
            "/release evidence --json",
            "/release package --json",
            "/release package-proof --json",
            "/release package-evidence --json",
            "/components --json",
            "/handoff --json"
          ],
          packageProof: {
            command: "/release package-evidence --json",
            sourceCommand: "/release package-proof --json",
            artifactStatus: "found",
            artifactPath: ".omega/chat-release-package-proofs/m1-r0/project--session-a.json",
            artifactSha256: "package-artifact-sha",
            receiptSha256: "package-receipt-sha",
            proofStatus: "executed",
            proofMode: "handoff-package-dispatch",
            totalCommands: 6,
            executedCommands: 6,
            blockedCommands: 0,
            handledCommandCount: 6,
            manualWorkCount: 1,
            outputDigest: "package-output-sha",
            outputContentIncluded: false
          },
          highlights: expect.arrayContaining([
            "/release package-evidence found package proof 6/6 command(s) executed with 0 blocked."
          ]),
          next: RELEASE_HANDOFF_PACKAGE_COMMANDS
        })
      });
    });

  it("proves the ready M-1 release gate state through /release", async () => {
    const out = capture();
    let builds = 0;
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: true,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 1,
      historyMessages: 2,
      userTurns: 1,
      backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false,
      setupPolicy: COMPLETED_SETUP_POLICY
    });
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createM1ReleaseSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => {
        builds += 1;
        return readiness;
      }
    }));

    await expect(registry.dispatch("/release --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release run --json", undefined)).resolves.toBe(true);

    const releaseLine = out.text().split("\n").find((line) => line.startsWith("{\"release\":"));
    expect(releaseLine).toBeDefined();
    const parsed = JSON.parse(releaseLine!) as {
      release: {
        status: string;
        command: string;
        aliases: string[];
        versionIdentity: {
          scope: string;
          releaseVersion: string;
          packageVersionsSynced: boolean;
          packageVersionMarker: string;
          note: string;
        };
        gates: {
          readiness: { status: string; ok: boolean; requiredReady: number; requiredTotal: number };
          components: { status: string; manifestStatus: string; ready: number; available: number; needsAction: number };
          acceptance: { status: string; preflightStatus: string; readyOrAvailable: number; total: number; remaining: number; commandQueueMode: string };
        };
        components: { status: string; coverage: { ready: number; available: number; needsAction: number } };
        bridgeCoverage: { protocol: string; status: string; expected: number; present: number; missing: number; missingCommands: string[] };
        requiredChecks: { remaining: number; percent: number };
        acceptance: { remaining: number; percent: number };
        blockers: { checks: string[]; acceptanceSteps: string[] };
        commandQueue: { mode: string; commands: string[]; placeholderResolution?: { runnable: boolean; deduped: boolean } };
        verification: {
          protocol: string;
          acceptanceStepCount: number;
          evidenceCommands: string[];
          expectedEvidence: string[];
          passCriteria: string[];
          commandQueue: { mode: string };
          placeholderResolution?: { runnable: boolean; deduped: boolean };
        };
        acceptanceExecution: {
          protocol: string;
          status: string;
          proofMode: string;
          preflightStatus: string;
          preflightReadyOrAvailable: number;
          executedSteps: number;
          notRunSteps: number;
          totalSteps: number;
          commandQueue: { mode: string; commands: string[]; placeholderResolution?: { runnable: boolean; deduped: boolean } };
          summary: string;
        };
        handoffPackage: {
          protocol: string;
          status: string;
          sourceCommands: string[];
          proofCommands: string[];
          packageCommands: string[];
          gates: { readiness: string; components: string; acceptance: string };
          commandQueue: { mode: string; commands: string[] };
          next: string[];
          summary: string;
        };
        next: string[];
        summary: string;
      };
    };
    expect(parsed.release).toMatchObject({
      status: "ready",
      command: "/release --json",
      aliases: ["/ship --json", "/m1-release --json", "/release-status --json"],
      versionIdentity: {
        scope: "m1-chat-release-contract",
        releaseVersion: "0.1.0",
        packageVersionsSynced: false,
        packageVersionMarker: "0.0.1",
        note: "0.1.0 is the M-1 release identity; workspace package versions remain pre-baseline until the deferred version-sync slice."
      },
      gates: {
        readiness: { status: "ready", ok: true, requiredReady: 10, requiredTotal: 10 },
        components: { status: "ready", manifestStatus: "ready", ready: 8, available: 1, needsAction: 0 },
        acceptance: { status: "ready", preflightStatus: "ready", readyOrAvailable: 6, total: 6, remaining: 0, commandQueueMode: "runbook" }
      },
      components: {
        status: "ready",
        coverage: { ready: 8, available: 1, needsAction: 0 }
      },
      bridgeCoverage: expect.objectContaining(RELEASE_BRIDGE_COVERAGE),
      requiredChecks: { remaining: 0, percent: 100 },
      acceptance: { remaining: 0, percent: 100 },
      blockers: { checks: [], acceptanceSteps: [] },
      commandQueue: {
        mode: "runbook",
        placeholderResolution: { runnable: true, deduped: true }
      },
      releaseCandidate: {
        protocol: "omega-chat-m1-release-candidate/v0",
        status: "needs-run",
        releasePreflight: "ready",
        artifactStatus: "missing",
        missingProtocols: [
          "omega-chat-m1-readiness/v0",
          "omega-chat-m1-release/v0",
          "omega-chat-handoff/v0",
          "omega-chat-external-platform-inventory/v0",
          "omega-chat-external-platform-command-parity/v0"
        ],
        checks: {
          releasePreflightReady: true,
          artifactFound: false,
          allEligibleCommandReceiptsExecuted: false,
          noModelTurnRequested: false,
          outputContentOmitted: false,
          expectedProtocolsPresent: false,
          skippedCommandsClassified: false
        },
        next: ["/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json"]
      },
      verification: {
        protocol: "omega-chat-m1-release-verification/v0",
        acceptanceStepCount: 6,
        evidenceCommands: expect.arrayContaining([
          ...SETUP_PROOF_EVIDENCE_COMMANDS,
          ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
          "/readiness --json",
          "/release --json",
          "/release run --json",
          "/release evidence --json",
          "/handoff --json"
        ]),
        expectedEvidence: expect.arrayContaining([
          ...SETUP_PROOF_EXPECTED_EVIDENCE,
          "tool/MCP/platform inspection receipts for /platforms, /platforms --parity, /mcp, /mcp list, /resources, /prompts, /prompts registry, /apps, /plugins, /skills, /hooks, and /ide default to command-only/no-live-probe evidence",
          "omega-chat-m1-release/v0 embeds omega-chat-m1-release-verification/v0 proof block",
          "omega-chat-m1-release-run/v0 persists an omega-chat-m1-release-run-artifact/v0 workspace artifact",
          "omega-chat-m1-release-run-artifact-inspection/v0 inspects persisted release-run artifacts without raw child output",
          `omega-chat-m1-release-handoff-package/v0 at release.handoffPackage lists first-release packageCommands: ${RELEASE_HANDOFF_PACKAGE_COMMANDS.join(", ")}`,
          "omega-chat-handoff/v0 includes resume command and M-1 acceptance guide metadata"
        ]),
        passCriteria: expect.arrayContaining([
          "dry-run succeeds before apply",
          "default tool/MCP/platform inspection does not live-probe; MCP resource/prompt reads require explicit --live or --probe",
          "release verification proof block carries evidence, expected evidence, pass criteria, command queue, and receipt-only safety",
          "release run persists a deterministic artifact and release evidence inspects it without rerunning commands",
          `release.handoffPackage names ${RELEASE_HANDOFF_PACKAGE_COMMANDS_GRAMMAR} as first-release acceptance proof commands`,
          "handoff commands do not read secrets or start a model turn"
        ]),
        commandQueue: { mode: "runbook" },
        placeholderResolution: { runnable: true, deduped: true }
      },
      acceptanceExecution: {
        protocol: "omega-chat-m1-release-acceptance-execution/v0",
        status: "not-run",
        proofMode: "receipt-only-preflight",
        preflightStatus: "ready",
        preflightReadyOrAvailable: 6,
        executedSteps: 0,
        notRunSteps: 6,
        totalSteps: 6,
        commandQueue: {
          mode: "runbook",
          placeholderResolution: { runnable: true, deduped: true }
        },
        summary: "Acceptance preflight is ready, but this receipt has not executed the runbook; run the command queue before claiming executed acceptance."
      },
      handoffPackage: {
        protocol: "omega-chat-m1-release-handoff-package/v0",
        status: "ready",
        sourceCommands: RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
        proofCommands: RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
        packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
        gates: { readiness: "ready", components: "ready", acceptance: "ready" },
        commandQueue: { mode: "runbook" },
        next: RELEASE_HANDOFF_PACKAGE_COMMANDS,
        summary: `M-1.R0 release.handoffPackage evidence is ready to package through ${RELEASE_HANDOFF_PACKAGE_COMMANDS.join(" -> ")}.`
      },
      next: expect.arrayContaining([...RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS]),
      summary: "M-1.R0 release preflight is ready; acceptance runbook evidence is missing or incomplete. Run the acceptance queue and package handoff evidence."
    });
    expect(parsed.release.commandQueue.commands).toContain("/handoff --json");
    expect(parsed.release.acceptanceExecution.commandQueue.commands).toContain("/handoff --json");
    const releaseRunLine = out.text().split("\n").find((line) => line.startsWith("{\"releaseRun\":"));
    expect(releaseRunLine).toBeDefined();
    const parsedReleaseRun = JSON.parse(releaseRunLine!) as {
      releaseRun: {
        protocol: string;
        command: string;
        status: string;
        proofMode: string;
        executionStatus: string;
        preflightStatus: string;
        commandQueue: { mode: string; placeholderResolution?: { runnable: boolean; deduped: boolean } };
        counts: { totalCommands: number; eligibleCommands: number; skippedCommands: number; executedCommands: number };
        eligibleCommands: Array<{ command: string; disposition: string; kind: string; execution: string }>;
        skippedCommands: Array<{ command: string; disposition: string; kind: string; reason: string; execution: string }>;
        safety: { receiptOnly: boolean; runsCommands: boolean; dispatchesSlashCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
      };
    };
    expect(parsedReleaseRun.releaseRun).toMatchObject({
      protocol: "omega-chat-m1-release-run/v0",
      command: "/release run --json",
      status: "planned",
      proofMode: "safe-default-dry-run",
      executionStatus: "not-run",
      preflightStatus: "ready",
      commandQueue: {
        mode: "runbook",
        placeholderResolution: { runnable: true, deduped: true }
      },
      counts: {
        executedCommands: 0
      },
      eligibleCommands: expect.arrayContaining([
        expect.objectContaining({
          command: "/models --json",
          disposition: "eligible",
          kind: "chat-command-only",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/society plan --json",
          disposition: "eligible",
          kind: "chat-command-only",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/society form --goal verify chat release --json",
          disposition: "eligible",
          kind: "chat-command-only",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/pr-comments --json",
          disposition: "eligible",
          kind: "chat-command-only",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/release --json",
          disposition: "eligible",
          kind: "chat-command-only",
          execution: "not-run"
        })
      ]),
      skippedCommands: expect.arrayContaining([
        expect.objectContaining({
          command: "/setup apply --answers .omega/setup.answers.json --yes --json",
          disposition: "skipped",
          kind: "chat-stateful",
          reason: "writes project setup config",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/add packages/cli/src/chat/readiness-surface.ts",
          disposition: "skipped",
          kind: "chat-stateful",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/background researcher inspect local acceptance routing",
          disposition: "skipped",
          kind: "background-task",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/copy-context --json",
          disposition: "skipped",
          kind: "clipboard-side-effect",
          execution: "not-run"
        })
      ]),
      safety: {
        receiptOnly: true,
        runsCommands: false,
        dispatchesSlashCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsedReleaseRun.releaseRun.counts.totalCommands).toBe(
      parsedReleaseRun.releaseRun.counts.eligibleCommands + parsedReleaseRun.releaseRun.counts.skippedCommands
    );
    expect(out.text()).toContain("M-1 release:");
    expect(out.text()).toContain("release        omega-chat-terminal-baseline/m1-r0 · M-1 v0.1.0 · ready");
    expect(out.text()).toContain("version scope  m1-chat-release-contract · packages synced=false · marker=0.0.1");
    expect(out.text()).toContain("bridge         complete · 21/21 present · 0 missing");
    expect(out.text()).toContain("acceptance run not-run · receipt-only-preflight · preflight=ready");
    expect(out.text()).toContain("gates          readiness=ready · components=ready · acceptance=ready");
    expect(out.text()).toContain("queue          runbook");
    expect(out.text()).toContain("verification   ");
    expect(out.text()).toContain(`package        release.handoffPackage ready · ${RELEASE_HANDOFF_PACKAGE_COMMANDS.join(" -> ")}`);
    expect(out.text()).toContain("chat/m1-acceptance-verification.ts");
    expect(builds).toBe(3);
  });

  it("blocks /release when bridge route coverage is incomplete", async () => {
    const out = capture();
    const readiness = buildM1Readiness({
      workspaceRoot: "/tmp/project",
      projectId: "project",
      sessionId: "session-a",
      model: "fixture",
      providerId: "fixture-provider",
      setupConfigured: true,
      toolCount: 4,
      mcpToolCount: 1,
      mcpConfigured: 1,
      pinnedContextCount: 1,
      historyMessages: 2,
      userTurns: 1,
      backgroundTasks: { running: 0, done: 1, failed: 0, stale: 0 },
      healthStatus: "ok",
      learningEnabled: true,
      preactionDeny: false,
      setupPolicy: COMPLETED_SETUP_POLICY
    });
    const missingCommand = readiness.routeCoverage.bridgeCoverage.expectedCommands.at(-1)!;
    const readinessWithMissingBridge = {
      ...readiness,
      routeCoverage: {
        ...readiness.routeCoverage,
        bridgeCoverage: {
          ...readiness.routeCoverage.bridgeCoverage,
          status: "missing" as const,
          present: readiness.routeCoverage.bridgeCoverage.expected - 1,
          missing: 1,
          presentCommands: readiness.routeCoverage.bridgeCoverage.expectedCommands.filter((command) => command !== missingCommand),
          missingCommands: [missingCommand]
        }
      }
    };
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createM1ReleaseSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      buildReadiness: () => readinessWithMissingBridge
    }));

    await expect(registry.dispatch("/release --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/release", undefined)).resolves.toBe(true);

    const releaseLine = out.text().split("\n").find((line) => line.startsWith("{\"release\":"));
    expect(releaseLine).toBeDefined();
    const parsed = JSON.parse(releaseLine!) as {
      release: {
        status: string;
        gates: {
          readiness: { status: string };
          components: {
            status: string;
            manifestStatus: string;
            bridgeCoverageStatus: string;
            bridgeExpected: number;
            bridgePresent: number;
            bridgeMissing: number;
          };
          acceptance: { status: string };
        };
        bridgeCoverage: { status: string; expected: number; present: number; missing: number; missingCommands: string[] };
        releaseCandidate: { releasePreflight: string };
        handoffPackage: { gates: { components: string } };
        next: string[];
        summary: string;
      };
    };
    expect(parsed.release).toMatchObject({
      status: "blocked",
      gates: {
        readiness: { status: "ready" },
        components: {
          status: "blocked",
          manifestStatus: "ready",
          bridgeCoverageStatus: "missing",
          bridgeExpected: 21,
          bridgePresent: 20,
          bridgeMissing: 1
        },
        acceptance: { status: "ready" }
      },
      bridgeCoverage: expect.objectContaining({
        protocol: "omega-chat-m1-route-bridge-coverage/v0",
        status: "missing",
        expected: 21,
        present: 20,
        missing: 1,
        missingCommands: [missingCommand]
      }),
      releaseCandidate: { releasePreflight: "blocked" },
      handoffPackage: { gates: { components: "blocked" } },
      next: expect.arrayContaining(["/components --json", "/framework --json"]),
      summary: "M-1.R0 release blocked: 1 bridge command(s) missing from route coverage before M-1.R0 release."
    });
    expect(out.text()).toContain("bridge         missing · 20/21 present · 1 missing");
    expect(out.text()).toContain("gates          readiness=ready · components=blocked · acceptance=ready");
  });
});

function releaseRunArtifactInspectionFixture(): ChatM1ReleaseRunArtifactInspectionReceipt {
  return {
    protocol: "omega-chat-m1-release-run-artifact-inspection/v0",
    command: "/release evidence --json",
    aliases: ["/release artifact --json", "/release proof --json", "/release last-run --json"],
    sourceCommand: "/release run --json",
    status: "found",
    artifact: {
      protocol: "omega-chat-m1-release-run-artifact-ref/v0",
      kind: "workspace-json-file",
      path: ".omega/chat-release-runs/m1-r0/project--session-a.json",
      absolutePath: "/tmp/project/.omega/chat-release-runs/m1-r0/project--session-a.json",
      sha256: "artifact-sha",
      bytes: 1234,
      receiptSha256: "receipt-sha"
    },
    releaseRun: {
      protocol: "omega-chat-m1-release-run/v0",
      command: "/release run --json",
      status: "planned",
      proofMode: "safe-default-dry-run",
      executionStatus: "not-run",
      preflightStatus: "needs-action",
      commandQueue: {
        mode: "blockers",
        commands: ["/blockers --json"]
      },
      counts: {
        totalCommands: 1,
        eligibleCommands: 1,
        skippedCommands: 0,
        executedCommands: 0
      },
      evidence: {
        protocol: "omega-chat-m1-release-run-evidence/v0",
        childReceiptCount: 0,
        childRecordCount: 0,
        handledCommandCount: 0,
        modelTurnRequestedCount: 0,
        outputDigest: "output-sha",
        outputContentIncluded: false,
        protocols: [],
        nestedProtocols: [],
        recordKeys: [],
        skippedByKind: [],
        manualCommandCount: 0,
        summary: "0 command-only receipt(s) captured; 0 manual/skipped command(s); 0 protocol(s)."
      },
      next: ["/release run --json"],
      summary: "Fixture release-run artifact inspection."
    },
    contentIncluded: false,
    next: ["/release run --json"],
    safety: {
      readOnly: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}

function readyReleaseRunArtifactInspectionFixture(): ChatM1ReleaseRunArtifactInspectionReceipt {
  return {
    ...releaseRunArtifactInspectionFixture(),
    releaseRun: {
      protocol: "omega-chat-m1-release-run/v0",
      command: "/release run --json",
      status: "executed",
      proofMode: "command-only-dispatch",
      executionStatus: "executed",
      preflightStatus: "ready",
      commandQueue: {
        mode: "runbook",
        commands: ["/readiness --json", "/release --json", "/handoff --json", "/platforms --json", "/platforms --parity --json"]
      },
      counts: {
        totalCommands: 5,
        eligibleCommands: 5,
        skippedCommands: 0,
        executedCommands: 5
      },
      evidence: {
        protocol: "omega-chat-m1-release-run-evidence/v0",
        childReceiptCount: 5,
        childRecordCount: 5,
        handledCommandCount: 5,
        modelTurnRequestedCount: 0,
        outputDigest: "ready-output-sha",
        outputContentIncluded: false,
        protocols: [
          "omega-chat-m1-readiness/v0",
          "omega-chat-m1-release/v0",
          "omega-chat-handoff/v0",
          "omega-chat-external-platform-inventory/v0",
          "omega-chat-external-platform-command-parity/v0"
        ],
        nestedProtocols: [
          "omega-chat-live-terminal-ux/v0",
          "omega-chat-active-turn-queue/v0",
          "omega-chat-now-terminal-receipt/v0",
          "omega-chat-external-platform-terminal-ux-parity/v0",
          "omega-chat-external-platform-native-command-proof/v0",
          "omega-chat-external-platform-native-alias-proof/v0"
        ],
        recordKeys: ["readiness", "release", "handoff", "externalPlatformInventory", "externalPlatformParity"],
        skippedByKind: [],
        manualCommandCount: 0,
        summary: "5 command-only receipt(s) captured; 0 manual/skipped command(s); 5 protocol(s)."
      },
      next: ["/release package --json", "/release package-proof --json", "/release package-evidence --json", ...RELEASE_HANDOFF_PACKAGE_COMMANDS],
      summary: "Fixture release-run artifact inspection is ready."
    },
    next: ["/release package --json", "/release package-proof --json", "/release package-evidence --json", ...RELEASE_HANDOFF_PACKAGE_COMMANDS]
  };
}

function packageProofCommandOutput(command: string): string {
  if (command === "/release package --json") {
    return `${JSON.stringify({
      releasePackage: {
        protocol: "omega-chat-m1-release-package/v0",
        command: "/release package --json",
        status: "ready"
      }
    })}\n`;
  }
  if (command === "/copy-context --json") {
    return `${JSON.stringify({
      copy: {
        protocol: "omega-chat-copy/v0",
        command: "/copy-context --json",
        ok: false,
        status: "fallback-ready",
        target: "context",
        copiedToClipboard: false,
        fallbackReady: true,
        modelTurn: false
      }
    })}\n`;
  }
  if (command === "/handoff --json") {
    return `${JSON.stringify({
      handoff: {
        protocol: "omega-chat-handoff/v0",
        command: "/handoff --json",
        status: "ready"
      }
    })}\n`;
  }
  if (command === "/sessions --json") {
    return `${JSON.stringify({
      sessions: {
        protocol: "omega-chat-sessions/v0",
        command: "/sessions --json",
        count: 1
      }
    })}\n`;
  }
  if (command === "/channels --json") {
    return `${JSON.stringify({
      channels: {
        protocol: "omega-chat-channels/v0",
        command: "/channels --json",
        status: "ready"
      }
    })}\n`;
  }
  if (command === "/notifications --json") {
    return `${JSON.stringify({
      notifications: {
        protocol: "omega-chat-notifications/v0",
        command: "/notifications --json",
        status: "ready"
      }
    })}\n`;
  }
  throw new Error(`unexpected package proof command: ${command}`);
}

function packageProofArtifactInspectionFixture(): ChatM1ReleasePackageProofArtifactInspectionReceipt {
  return {
    protocol: "omega-chat-m1-release-package-proof-artifact-inspection/v0",
    command: "/release package-evidence --json",
    aliases: ["/release handoff-evidence --json", "/release package-artifact --json"],
    sourceCommand: "/release package-proof --json",
    status: "found",
    artifact: {
      protocol: "omega-chat-m1-release-package-proof-artifact-ref/v0",
      kind: "workspace-json-file",
      path: ".omega/chat-release-package-proofs/m1-r0/project--session-a.json",
      absolutePath: "/tmp/project/.omega/chat-release-package-proofs/m1-r0/project--session-a.json",
      sha256: "package-artifact-sha",
      bytes: 1234,
      receiptSha256: "package-receipt-sha"
    },
    packageProof: {
      protocol: "omega-chat-m1-release-package-proof/v0",
      command: "/release package-proof --json",
      status: "executed",
      proofMode: "handoff-package-dispatch",
      releasePackageStatus: "ready",
      releaseRunArtifactStatus: "found",
      commandQueue: {
        mode: "handoff-package",
        commands: ["/release package --json", ...CHAT_MANUAL_HANDOFF_COMMANDS]
      },
      counts: {
        totalCommands: 6,
        executedCommands: 6,
        blockedCommands: 0
      },
      evidence: {
        protocol: "omega-chat-m1-release-package-proof-evidence/v0",
        source: "releasePackageProof.childReceipts",
        childReceiptCount: 6,
        childRecordCount: 6,
        handledCommandCount: 6,
        modelTurnRequestedCount: 0,
        outputDigest: "package-output-sha",
        outputContentIncluded: false,
        compactedRecords: true,
        protocols: ["omega-chat-m1-release-package/v0", "omega-chat-copy/v0", "omega-chat-handoff/v0", "omega-chat-sessions/v0", "omega-chat-channels/v0", "omega-chat-notifications/v0"],
        nestedProtocols: [],
        recordKeys: RELEASE_HANDOFF_PACKAGE_RECORD_KEYS,
        summary: "6 package proof command(s) captured; 6 protocol(s)."
      },
      manualWork: {
        protocol: "omega-chat-m1-release-manual-work-ref/v0",
        source: "releasePackage.manualWork",
        command: "/release package-proof --json",
        sourceCommand: "/release package --json",
        evidenceCommand: "/release evidence --json",
        releaseRunArtifact: {
          command: "/release evidence --json",
          status: "found",
          path: ".omega/chat-release-runs/m1-r0/project--session-a.json",
          receiptSha256: "release-run-receipt-sha",
          outputDigest: "release-run-output-sha"
        },
        count: 1,
        skippedByKind: [{ kind: "clipboard-side-effect", count: 1 }],
        commandCount: 1,
        summary: "1 manual/skipped command(s) are classified and intentionally excluded from the automated release runner.",
        safety: {
          executedInReceipt: false,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false,
          outputContentIncluded: false
        }
      },
      next: ["/release package-evidence --json", "/release notes --json"],
      summary: "Captured final package proof commands and persisted compact handoff evidence."
    },
    contentIncluded: false,
    next: ["/release package-evidence --json", "/release notes --json"],
    safety: {
      readOnly: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}
