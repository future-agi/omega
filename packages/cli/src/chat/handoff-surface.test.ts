import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  buildHandoffReceipt,
  createHandoffSlashCommand,
  createRecapSlashCommand,
  type ChatHandoffReceipt
} from "./handoff-surface.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import type { ChatContextSnapshot } from "./status-formatters.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

interface TestContext {
  readonly value?: string;
}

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

function handoffSurface(receipt: ChatHandoffReceipt, workflow?: ChatWorkflowTurnReceipt) {
  const out = capture();
  const input = {
    io: { stdout: out.stdout },
    json: false,
    buildReceipt: () => receipt,
    ...(workflow !== undefined ? { getLastWorkflowReceipt: () => workflow } : {})
  };
  const registry = new ChatSlashRegistry<TestContext>().registerAll([
    createHandoffSlashCommand<TestContext>(input),
    createRecapSlashCommand<TestContext>(input)
  ]);
  return { out, registry, ctx: {} as TestContext };
}

function parseJsonLine(text: string): unknown {
  const line = text.split("\n").find((candidate) => candidate.trim().length > 0);
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

function parseJsonLines(text: string): unknown[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

const RELEASE_PACKAGE_SEQUENCE_REFERENCE = {
  protocol: "omega-chat-m1-release-package-sequence/v0",
  command: "/release package --json",
  path: "releasePackage.finalSequence",
  commands: [
    "/release run --json",
    "/release evidence --json",
    "/release package --json",
    "/release package-proof --json",
    "/release package-evidence --json",
    ...CHAT_MANUAL_HANDOFF_COMMANDS
  ],
  afterRunProofCommand: "/release package --json",
  runnerDisposition: "after-run-proof",
  safety: {
    receiptOnly: true,
    runsCommands: false,
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false
  }
} as const;

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "handoff continuity integration work",
      signalCount: 3,
      signals: ["handoff", "context", "continuation"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-handoff",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /handoff --json before claiming continuation handoff readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}

const REVIEW_RECOVERY_REFERENCE = {
  protocol: "omega-chat-handoff-review-recovery/v0",
  sourceReceipt: "omega-chat-diff-review/v0",
  contextCommand: "/workflow context-diff --json",
  inspectCommand: "/diff --json",
  recoverCommands: ["/undo --json", "/redo --json"],
  verifyCommands: ["/test [command]"],
  commands: ["/workflow context-diff --json", "/diff --json", "/undo --json", "/redo --json", "/test [command]"],
  safety: {
    receiptOnly: true,
    runsCommands: false,
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false,
    editRecoveryCommandsRun: false
  }
} as const;

describe("handoff chat surface", () => {
  it("/recap emits a deterministic no-model session recap from handoff evidence", async () => {
    const surface = handoffSurface(fixtureHandoffReceipt({
      turns: 2,
      historyMessages: 4,
      pinnedContexts: 1,
      sourceRefs: 1,
      backgroundDone: 1,
      backgroundCancelled: 1
    }));

    await expect(surface.registry.dispatch("/recap --json", surface.ctx)).resolves.toBe(true);

    const parsed = parseJsonLine(surface.out.text()) as {
      recap: {
        protocol: string;
        command: string;
        aliases: string[];
        sourceCommand: string;
        status: string;
        summary: string;
        session: { id: string; resumeCommand: string };
        runtime: { turns: number; historyMessages: number; model: string; provider: string };
        instructions: { status: string; sourceCount: number; command: string };
        context: { pinnedContexts: number; sourceRefs: number; contextPackStatus: string; command: string };
        background: { total: number; done: number; cancelled: number; command: string };
        lastTurn: { user: string; assistant: string; truncated: boolean };
        releasePackageSequence: typeof RELEASE_PACKAGE_SEQUENCE_REFERENCE;
        commands: {
          fullHandoff: string;
          handoffNext: string;
          copyContext: string;
          sessions: string;
          release: string;
          releasePackage: string;
          releaseNotes: string;
        };
        next: string[];
        safety: { receiptOnly: boolean; modelSummaryCall: boolean; runsCommands: boolean; writes: boolean; modelTurn: boolean };
      };
    };
    expect(parsed.recap).toMatchObject({
      protocol: "omega-chat-recap/v0",
      command: "/recap --json",
      aliases: ["/summary --json"],
      sourceCommand: "/handoff --json",
      status: "ready",
      summary: "Session session-1 has 2 turn(s), 4 history message(s), 1 pinned context item(s), and 1 completed background task(s).",
      session: {
        id: "session-1",
        resumeCommand: "omega chat --workspace /workspace --session session-1"
      },
      runtime: { turns: 2, historyMessages: 4, model: "fixture-model", provider: "fixture-provider" },
      instructions: { status: "active", sourceCount: 1, command: "/instructions --json" },
      context: { pinnedContexts: 1, sourceRefs: 1, contextPackStatus: "needs-context", command: "/context --json" },
      background: { total: 2, done: 1, cancelled: 1, command: "/tasks --json" },
      lastTurn: { user: "implement a handoff receipt", assistant: "done", truncated: false },
      releasePackageSequence: RELEASE_PACKAGE_SEQUENCE_REFERENCE,
      commands: {
        fullHandoff: "/handoff --json",
        handoffNext: "/handoff next --json",
        copyContext: "/copy-context --json",
        sessions: "/sessions --json",
        release: "/release --json",
        releasePackage: "/release package --json",
        releaseNotes: "/release notes --json"
      },
      next: ["/handoff --json", "/copy-context --json", "/sessions --json", "/release notes --json"],
      safety: {
        receiptOnly: true,
        modelSummaryCall: false,
        runsCommands: false,
        writes: false,
        modelTurn: false
      }
    });
  });

  it("/summary aliases /recap and recap rejects extra args before side effects", async () => {
    const surface = handoffSurface(fixtureHandoffReceipt({ turns: 0, historyMessages: 0 }));

    await expect(surface.registry.dispatch("/summary --json", surface.ctx)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/recap extra --json", surface.ctx)).resolves.toBe(true);

    const lines = surface.out.text().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as unknown);
    expect(lines[0]).toEqual({
      recap: expect.objectContaining({
        protocol: "omega-chat-recap/v0",
        status: "needs-work",
        next: ["/handoff next --json", "/context next --json", "/workflow context-diff --json"]
      })
    });
    expect(lines[1]).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/recap",
        reason: "invalid-arguments",
        args: "extra --json",
        valid: ["/recap --json", "/summary --json"]
      })
    });
  });

  it("/handoff JSON names /acceptance as a workflow-guide alias, not an acceptance executor", async () => {
    const surface = handoffSurface(fixtureHandoffReceipt({ turns: 1, historyMessages: 2 }));

    await expect(surface.registry.dispatch("/handoff --json", surface.ctx)).resolves.toBe(true);

    const parsed = parseJsonLine(surface.out.text()) as {
      handoff: {
        acceptance: Record<string, unknown>;
        releaseHandoffPackage: Record<string, unknown>;
        releasePackageSequence: Record<string, unknown>;
        messagingHandoff: {
          protocol: string;
          delivery: string;
          liveDelivery: string;
          path: string[];
          liveDeliveryBoundary: {
            backendDelivery: string;
            cloudDelivery: string;
          };
          safety: Record<string, unknown>;
        };
        next: string[];
      };
    };
    expect(parsed.handoff.acceptance).toEqual({
      protocol: "omega-chat-handoff-acceptance/v0",
      milestone: "M-1 usable terminal chat layer",
      readinessCommand: "/readiness --json",
      releaseCommand: "/release --json",
      releaseRunCommand: "/release run --json",
      releaseEvidenceCommand: "/release evidence --json",
      releasePackageCommand: "/release package --json",
      workflowCommand: "/workflow m1 --json",
      acceptanceGuideCommand: "/acceptance --json",
      acceptanceCommand: "/acceptance --json",
      completionCommand: "/handoff --json",
      evidenceCommands: ["/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/workflow m1 --json", ...CHAT_MANUAL_HANDOFF_COMMANDS]
    });
    expect(parsed.handoff.releaseHandoffPackage).toEqual({
      protocol: "omega-chat-m1-release-handoff-package/v0",
      command: "/release --json",
      path: "release.handoffPackage",
      packageCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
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
    expect(parsed.handoff.releasePackageSequence).toEqual(RELEASE_PACKAGE_SEQUENCE_REFERENCE);
    expect(parsed.handoff.messagingHandoff).toMatchObject({
      protocol: "omega-chat-messaging-handoff-path/v0",
      delivery: "manual-paste",
      liveDelivery: "external-setup-required",
      path: CHAT_MANUAL_HANDOFF_COMMANDS,
      liveDeliveryBoundary: {
        backendDelivery: "unavailable-in-chat",
        cloudDelivery: "hidden-from-default-human-output"
      },
      safety: {
        receiptOnly: true,
        commandsNotExecuted: true,
        commandOnly: true,
        runsCommands: false,
        startsOAuth: false,
        opensBrowser: false,
        runsShell: false,
        liveNetwork: false,
        readsSecrets: false,
        writes: false,
        modelTurn: false
      }
    });
    expect(parsed.handoff.next).toEqual(expect.arrayContaining(["/release --json", "/workflow m1 --json"]));
    expect(parsed.handoff.next).not.toContain("/acceptance --json");
  });

  it("threads latest workflow cockpit evidence into handoff, next, and recap receipts", async () => {
    const surface = handoffSurface(fixtureHandoffReceipt({ turns: 1, historyMessages: 2 }), workflowReceipt());

    await expect(surface.registry.dispatch("/handoff --json", surface.ctx)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/handoff next --json", surface.ctx)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/recap --json", surface.ctx)).resolves.toBe(true);

    const lines = parseJsonLines(surface.out.text()) as Array<{
      handoff?: {
        workflow?: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: {
            available: boolean;
            summary: readonly string[];
          };
        };
      };
      handoffNext?: { workflow?: { summary: string; blocker?: string; last: { available: boolean } } };
      recap?: { workflow?: { summary: string; blocker?: string; last: { available: boolean } } };
    }>;

    expect(lines[0]?.handoff?.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.",
      blocker: "needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(lines[0]?.handoff?.workflow?.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /handoff --json before claiming continuation handoff readiness.",
      "organs: external research 1; runtime organs 1; capability map 1; covered 3; full-stack organs yes"
    ]));
    expect(lines[1]?.handoffNext?.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.",
      blocker: "needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.",
      last: { available: true }
    });
    expect(lines[2]?.recap?.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.",
      blocker: "needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.",
      last: { available: true }
    });

    const human = handoffSurface(fixtureHandoffReceipt({ turns: 1, historyMessages: 2 }), workflowReceipt());
    await expect(human.registry.dispatch("/handoff", human.ctx)).resolves.toBe(true);
    await expect(human.registry.dispatch("/handoff repair", human.ctx)).resolves.toBe(true);
    await expect(human.registry.dispatch("/recap", human.ctx)).resolves.toBe(true);

    expect(human.out.text()).toContain("workflow        : needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.");
    expect(human.out.text()).toContain("workflow       needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.");
    expect(human.out.text()).toContain("workflow      needs setup: next action Inspect /handoff --json before claiming continuation handoff readiness.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("/handoff JSON carries cancelled background counts", async () => {
    const surface = handoffSurface(fixtureHandoffReceipt({ turns: 1, historyMessages: 2, backgroundDone: 1, backgroundCancelled: 1 }));

    await expect(surface.registry.dispatch("/handoff --json", surface.ctx)).resolves.toBe(true);

    const parsed = parseJsonLine(surface.out.text()) as {
      handoff: { background: { total: number; done: number; cancelled: number; command: string } };
    };
    expect(parsed.handoff.background).toMatchObject({
      total: 2,
      done: 1,
      cancelled: 1,
      command: "/tasks --json"
    });
  });

  it("/handoff next exposes handoff remediation commands without a model turn", async () => {
    const surface = handoffSurface(fixtureHandoffReceipt({ turns: 0, historyMessages: 0 }));

    await expect(surface.registry.dispatch("/handoff next --json", surface.ctx)).resolves.toBe(true);

    expect(parseJsonLine(surface.out.text())).toEqual({
      handoffNext: {
        protocol: "omega-chat-handoff-next/v0",
        command: "/handoff next --json",
        aliases: ["/handoff repair --json", "/handoff progress --json", "/handoff todo --json"],
        sourceCommand: "/handoff --json",
        releaseHandoffPackage: {
          protocol: "omega-chat-m1-release-handoff-package/v0",
          command: "/release --json",
          path: "release.handoffPackage",
          packageCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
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
        releasePackageSequence: RELEASE_PACKAGE_SEQUENCE_REFERENCE,
        status: "needs-work",
        m1Blocker: true,
        session: {
          id: "session-1",
          project: "project-1",
          workspace: "/workspace",
          resumeCommand: "omega chat --workspace /workspace --session session-1"
        },
        runtime: { turns: 0, historyMessages: 0 },
        instructions: { status: "active", sourceCount: 1, command: "/instructions --json" },
        context: {
          pinnedContexts: 0,
          sourceRefs: 0,
          omittedItems: 0,
          contextPackStatus: "needs-context",
          command: "/context --json"
        },
        background: { total: 0, running: 0, done: 0, failed: 0, stale: 0, cancelled: 0, command: "/tasks --json" },
        evidence: [
          "0 turn(s)",
          "0 history message(s)",
          "0 pinned context item(s)",
          "0 source ref(s)",
          "0 completed background task(s)"
        ],
        nextCommand: "/workflow context-diff --json",
        reviewRecovery: REVIEW_RECOVERY_REFERENCE,
        commandGroups: {
          inspect: ["/status --json", "/sessions --json", "/context --json", "/copy-context --json"],
          createWork: ["/workflow context-diff --json", "/code <task>", "/test [command]", "/diff --json"],
          reviewRecovery: ["/workflow context-diff --json", "/diff --json", "/undo --json", "/redo --json", "/test [command]"],
          packageHandoff: CHAT_MANUAL_HANDOFF_COMMANDS,
          reviewM1: ["/blockers --json", "/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/workflow m1 --json"],
          proveM1: ["/blockers --json", "/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/workflow m1 --json"]
        },
        bridge: {
          protocol: "omega-chat-handoff-remediation-bridge/v0",
          command: "/handoff next --json",
          sourceCommand: "/handoff --json",
          status: "needs-work",
          m1Blocker: true,
          nextCommand: "/workflow context-diff --json",
          counts: {
            turns: 0,
            historyMessages: 0,
            pinnedContexts: 0,
            sourceRefs: 0,
            completedBackgroundTasks: 0,
            cancelledBackgroundTasks: 0
          },
          commandQueue: {
            mode: "handoff-remediation",
            commands: [
              "/status --json",
              "/sessions --json",
              "/context --json",
              "/copy-context --json",
              "/workflow context-diff --json",
              "/code <task>",
              "/test [command]",
              "/diff --json",
              "/undo --json",
              "/redo --json",
              "/handoff --json",
              "/channels --json",
              "/notifications --json",
              "/blockers --json",
              "/readiness --json",
              "/release --json",
              "/release run --json",
              "/release evidence --json",
              "/release package --json",
              "/release package-proof --json",
              "/release package-evidence --json",
              "/workflow m1 --json"
            ],
            inspectCommands: [
              "/status --json",
              "/sessions --json",
              "/context --json",
              "/workflow context-diff --json",
              "/diff --json",
              "/handoff --json",
              "/channels --json",
              "/notifications --json",
              "/blockers --json",
              "/readiness --json",
              "/release --json",
              "/release evidence --json",
              "/release package --json",
              "/release package-evidence --json",
              "/workflow m1 --json"
            ],
            createWorkCommands: ["/workflow context-diff --json", "/code <task>", "/test [command]", "/diff --json"],
            releaseProofCommands: ["/release run --json", "/release package-proof --json"],
            packageCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
            reviewRecoveryCommands: ["/workflow context-diff --json", "/diff --json", "/undo --json", "/redo --json", "/test [command]"],
            editRecoveryCommands: ["/undo --json", "/redo --json"],
            clipboardCommands: ["/copy-context --json"],
            modelWorkflowCommands: ["/code <task>"],
            commandRunnerCommands: ["/test [command]"],
            commandPolicy: {
              protocol: "omega-chat-route-command-policy/v0",
              mode: "mixed",
              literalCommands: [
                "/status --json",
                "/sessions --json",
                "/context --json",
                "/copy-context --json",
                "/workflow context-diff --json",
                "/diff --json",
                "/undo --json",
                "/redo --json",
                "/handoff --json",
                "/channels --json",
                "/notifications --json",
                "/blockers --json",
                "/readiness --json",
                "/release --json",
                "/release run --json",
                "/release evidence --json",
                "/release package --json",
                "/release package-proof --json",
                "/release package-evidence --json",
                "/workflow m1 --json"
              ],
              parameterizedCommands: ["/code <task>", "/test [command]"],
              parameterTokens: ["<task>", "[command]"],
              runsCommands: false,
              guidance: "fill parameter tokens before running parameterized commands; route maps do not execute commands"
            },
            topLevelCommandNotRun: true
          },
          commandPlans: expect.arrayContaining([
            expect.objectContaining({ position: 1, command: "/status --json", disposition: "safe-inspect", kind: "chat-command-only", execution: "not-run" }),
            expect.objectContaining({ position: 4, command: "/copy-context --json", disposition: "requires-clipboard", kind: "clipboard-side-effect", execution: "not-run" }),
            expect.objectContaining({ position: 6, command: "/code <task>", disposition: "requires-model-workflow", kind: "model-workflow", execution: "not-run" }),
            expect.objectContaining({ position: 7, command: "/test [command]", disposition: "requires-command-runner", kind: "chat-command-runner", execution: "not-run" }),
            expect.objectContaining({ position: 9, command: "/undo --json", disposition: "requires-edit-recovery", kind: "edit-recovery", execution: "not-run" }),
            expect.objectContaining({ position: 10, command: "/redo --json", disposition: "requires-edit-recovery", kind: "edit-recovery", execution: "not-run" }),
            expect.objectContaining({ position: 17, command: "/release run --json", disposition: "requires-release-proof-execution", kind: "release-proof-execution", execution: "not-run" }),
            expect.objectContaining({ position: 20, command: "/release package-proof --json", disposition: "requires-release-proof-execution", kind: "release-proof-execution", execution: "not-run" })
          ]),
          safety: {
            receiptOnly: true,
            runsCommands: false,
            writes: false,
            startsServer: false,
            readsSecrets: false,
            liveNetwork: false,
            modelTurn: false,
            commandExecution: false,
            topLevelCommandNotRun: true,
            handoffPackageCommandsRun: false,
            clipboardWritten: false
          }
        },
        safety: {
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      }
    });
  });

  it("/handoff next exposes explicit review and recovery commands for handoff continuity", async () => {
    const surface = handoffSurface(fixtureHandoffReceipt({ turns: 1, historyMessages: 2 }));

    await expect(surface.registry.dispatch("/handoff next --json", surface.ctx)).resolves.toBe(true);

    const parsed = parseJsonLine(surface.out.text()) as {
      handoffNext: {
        reviewRecovery: typeof REVIEW_RECOVERY_REFERENCE;
        commandGroups: { reviewRecovery: string[] };
        bridge: {
          commandQueue: {
            reviewRecoveryCommands: string[];
            editRecoveryCommands: string[];
            commandPolicy: { literalCommands: string[]; parameterizedCommands: string[] };
          };
          commandPlans: { command: string; disposition: string; kind: string; execution: string }[];
        };
      };
    };
    expect(parsed.handoffNext.reviewRecovery).toEqual(REVIEW_RECOVERY_REFERENCE);
    expect(parsed.handoffNext.commandGroups.reviewRecovery).toEqual(REVIEW_RECOVERY_REFERENCE.commands);
    expect(parsed.handoffNext.bridge.commandQueue.reviewRecoveryCommands).toEqual(REVIEW_RECOVERY_REFERENCE.commands);
    expect(parsed.handoffNext.bridge.commandQueue.editRecoveryCommands).toEqual(["/undo --json", "/redo --json"]);
    expect(parsed.handoffNext.bridge.commandQueue.commandPolicy.literalCommands).toEqual(expect.arrayContaining([
      "/workflow context-diff --json",
      "/diff --json",
      "/undo --json",
      "/redo --json"
    ]));
    expect(parsed.handoffNext.bridge.commandQueue.commandPolicy.parameterizedCommands).toContain("/test [command]");
    expect(parsed.handoffNext.bridge.commandPlans).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "/undo --json", disposition: "requires-edit-recovery", kind: "edit-recovery", execution: "not-run" }),
      expect.objectContaining({ command: "/redo --json", disposition: "requires-edit-recovery", kind: "edit-recovery", execution: "not-run" }),
      expect.objectContaining({ command: "/test [command]", disposition: "requires-command-runner", kind: "chat-command-runner", execution: "not-run" })
    ]));
  });

  it("/handoff repair human output points to copy and guide commands when handoff is ready", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const surface = handoffSurface(fixtureHandoffReceipt({ turns: 1, historyMessages: 2 }));

    await expect(surface.registry.dispatch("/handoff repair", surface.ctx)).resolves.toBe(true);

    const text = surface.out.text();
    expect(text).toContain("handoff next:");
    expect(text).toContain("receipt        omega-chat-handoff-next/v0");
    expect(text).toContain("status         ready");
    expect(text).toContain("bridge         omega-chat-handoff-remediation-bridge/v0 · ready · 22 plans");
    expect(text).toContain("next           /copy-context --json");
    expect(text).toContain("review/recover /workflow context-diff --json -> /diff --json -> /undo --json -> /redo --json -> /test [command]");
    expect(text).toContain("release pkg    /release --json -> release.handoffPackage (omega-chat-m1-release-handoff-package/v0)");
    expect(text).toContain("release seq    /release package --json -> releasePackage.finalSequence (omega-chat-m1-release-package-sequence/v0)");
    expect(text).toContain(`package        ${CHAT_MANUAL_HANDOFF_COMMANDS.join(" -> ")}`);
    expect(text).toContain("M-1 guide      /blockers --json -> /readiness --json -> /release --json -> /release run --json -> /release evidence --json -> /release package --json -> /release package-proof --json -> /release package-evidence --json -> /workflow m1 --json");
    expect(text).toContain("safety        no writes");
  });

  it("/handoff next keeps source refs visible without treating them as durable handoff evidence", async () => {
    const surface = handoffSurface(fixtureHandoffReceipt({
      turns: 0,
      historyMessages: 0,
      pinnedContexts: 0,
      sourceRefs: 2,
      backgroundDone: 0
    }));

    await expect(surface.registry.dispatch("/handoff next --json", surface.ctx)).resolves.toBe(true);

    const parsed = parseJsonLine(surface.out.text()) as {
      handoffNext: {
        status: string;
        m1Blocker: boolean;
        nextCommand: string;
        evidence: string[];
      };
    };
    expect(parsed.handoffNext).toMatchObject({
      status: "needs-work",
      m1Blocker: true,
      nextCommand: "/workflow context-diff --json"
    });
    expect(parsed.handoffNext.evidence).toEqual(expect.arrayContaining([
      "0 pinned context item(s)",
      "2 source ref(s)",
      "0 completed background task(s)"
    ]));
  });

  it("/handoff next treats command-only context and background artifacts as handoff evidence", async () => {
    const surface = handoffSurface(fixtureHandoffReceipt({
      turns: 0,
      historyMessages: 0,
      pinnedContexts: 1,
      sourceRefs: 1,
      backgroundDone: 1
    }));

    await expect(surface.registry.dispatch("/handoff next --json", surface.ctx)).resolves.toBe(true);

    const parsed = parseJsonLine(surface.out.text()) as {
      handoffNext: {
        status: string;
        m1Blocker: boolean;
        nextCommand: string;
        evidence: string[];
      };
    };
    expect(parsed.handoffNext).toMatchObject({
      status: "ready",
      m1Blocker: false,
      nextCommand: "/copy-context --json"
    });
    expect(parsed.handoffNext.evidence).toEqual(expect.arrayContaining([
      "1 pinned context item(s)",
      "1 source ref(s)",
      "1 completed background task(s)"
    ]));
  });
});

function fixtureHandoffReceipt(options: {
  readonly turns: number;
  readonly historyMessages: number;
  readonly pinnedContexts?: number;
  readonly sourceRefs?: number;
  readonly backgroundDone?: number;
  readonly backgroundCancelled?: number;
}): ChatHandoffReceipt {
  return buildHandoffReceipt({
    sessionId: "session-1",
    projectId: "project-1",
    workspaceRoot: "/workspace",
    model: "fixture-model",
    providerId: "fixture-provider",
    turns: options.turns,
    historyMessages: options.historyMessages,
    cost: {
      inputTokens: 10,
      outputTokens: 5,
      usd: 0,
      priced: false
    },
    context: fixtureContextSnapshot(options),
    projectInstructions: {
      protocol: "omega-chat-project-instructions/v0",
      status: "active",
      appliedChars: 12,
      sources: [
        {
          kind: "file",
          title: "AGENTS.md",
          path: "AGENTS.md",
          chars: 12,
          included: true,
          preview: "Use tests."
        }
      ],
      next: ["/instructions --json"]
    }
  });
}

function fixtureContextSnapshot(options: {
  readonly turns: number;
  readonly historyMessages: number;
  readonly pinnedContexts?: number;
  readonly sourceRefs?: number;
  readonly backgroundDone?: number;
  readonly backgroundCancelled?: number;
}): ChatContextSnapshot {
  const pinnedContexts = Array.from({ length: options.pinnedContexts ?? 0 }, (_, index) => ({
    path: `src/file-${index}.ts`,
    mode: "editable" as const,
    source: "/add" as const
  }));
  const sourceRefs = Array.from({ length: options.sourceRefs ?? 0 }, (_, index) => ({
    id: `pinned-${index}`,
    label: `src/file-${index}.ts`,
    source: `src/file-${index}.ts`,
    kind: "pinned-context" as const,
    path: `src/file-${index}.ts`,
    mode: "editable" as const,
    chars: 10,
    count: 1
  }));
  const doneBackgroundTasks = Array.from({ length: options.backgroundDone ?? 0 }, (_, index) => ({
    id: `bg-${index + 1}`,
    target: "researcher",
    status: "done" as const,
    task: "inspect context",
    startedAt: "2026-06-20T00:00:00.000Z",
    carriedTurns: 0,
    completedAt: "2026-06-20T00:00:00.000Z"
  }));
  const cancelledBackgroundTasks = Array.from({ length: options.backgroundCancelled ?? 0 }, (_, index) => ({
    id: `bg-cancelled-${index + 1}`,
    target: "coder",
    status: "cancelled" as const,
    task: "stopped work",
    startedAt: "2026-06-20T00:00:00.000Z",
    carriedTurns: 0,
    completedAt: "2026-06-20T00:01:00.000Z",
    error: "cancelled by operator"
  }));
  const backgroundTasks = [...doneBackgroundTasks, ...cancelledBackgroundTasks];
  return {
    protocol: "omega-chat-context/v0",
    sessionId: "session-1",
    projectId: "project-1",
    workspace: "/workspace",
    model: "fixture-model",
    provider: "fixture-provider",
    historyMessages: options.historyMessages,
    userTurns: options.turns,
    assistantTurns: options.turns,
    ...(options.turns > 0 ? { lastUser: "implement a handoff receipt", lastAssistant: "done" } : {}),
    pinnedContexts,
    sourceRefs,
    budget: {
      historyMessages: options.historyMessages,
      historyChars: 0,
      estimatedHistoryTokens: 0,
      pinnedContexts: pinnedContexts.length,
      sourceRefs: sourceRefs.length,
      toolDefinitions: 0,
      backgroundTasks: backgroundTasks.length,
      omittedItems: 0,
      snapshotPreviewChars: 0,
      hardLimits: {
        pinnedFileMaxLines: 400,
        pinnedDirectoryMaxEntries: 60
      }
    },
    omitted: [],
    contextPack: {
      protocol: "omega-chat-context-pack/v0",
      status: "needs-context",
      repairLinks: [],
      next: "/add <path>"
    },
    tools: { total: 0, mcp: 0, readOnly: 0 },
    backgroundTasks,
    operator: {
      rawMode: false,
      verboseMode: false,
      fastMode: false,
      effort: "medium",
      personality: "default",
      goal: undefined,
      title: undefined,
      theme: "auto",
      statusline: true,
      keymap: "default",
      vimMode: false,
      activeAgent: undefined,
      sideNotes: [],
      feedbackCount: 0,
      approvedCommands: [],
      extraReadDirs: [],
      archivedAt: undefined
    }
  };
}
