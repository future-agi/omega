import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { projectChatConfigPath, recordSetupInstructionProvenance, type ChatConfig } from "./config.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  buildChatSetupApply,
  buildChatSetupAnswerFilePlan,
  buildChatSetupBootstrap,
  buildChatSetupQuestions,
  buildChatSetupNext,
  buildChatSetupPlan,
  buildChatSetupSmoke,
  buildChatSetupVerify,
  CHAT_SETUP_COMMAND_REFERENCE,
  CHAT_SETUP_INVENTORY,
  CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
  formatSetupBootstrap,
  formatSetupApply,
  formatSetupNext,
  formatSetupQuestions,
  formatSetupPlan,
  formatSetupVerify,
  formatSetupWizardResult,
  runChatSetupWizard,
  type ChatSetupVerify,
  type ChatSetupVerifyCheck
} from "./setup-wizard.js";

const workspaces: string[] = [];
const expectedSetupProofCommands = [
  "/setup status --json",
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
const expectedSetupRouteInspectionCommands = expectedSetupProofCommands.filter((command) => command !== "/setup wizard" && command !== "/setup apply --answers .omega/setup.answers.json --yes --json");
const expectedSetupScriptSequence = [
  "/setup next --json",
  "/setup bootstrap --write --yes --json",
  "/setup plan --answers .omega/setup.answers.json --json",
  "/setup apply --answers .omega/setup.answers.json --yes --json",
  "/setup check --json",
  "/setup verify --json",
  "/setup smoke --json",
  "/copy-context --json",
  "/readiness --json",
  "/workflow m1 --json",
  "/acceptance --json",
  "/release --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  ...CHAT_MANUAL_HANDOFF_COMMANDS.slice(1)
] as const;
const expectedFirstRunPathSequence = [
  "/setup next --json",
  "/setup bootstrap --write --yes --json",
  "/setup plan --answers .omega/setup.answers.json --json",
  "/setup apply --answers .omega/setup.answers.json --yes --json",
  "/setup check --json",
  "/setup verify --json",
  "/setup smoke --json",
  "/copy-context --json",
  "/readiness --json",
  "/workflow m1 --json",
  "/acceptance --json",
  "/release --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  ...CHAT_MANUAL_HANDOFF_COMMANDS.slice(1)
] as const;

describe("chat setup verify", () => {
  afterEach(() => {
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("includes realtime, notification, and smoke policies in setup plan config and diff", () => {
    const workspace = makeWorkspace();

    const plan = buildChatSetupPlan({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false
    });

    expect(plan.proposedConfig.setup).toMatchObject({
      realtimePolicy: "terminal-streaming-passive",
      notificationPolicy: "permissions-watch-on-demand",
      smokePreference: "local-no-secret"
    });
    expect(plan.proposedConfig.terminalPreferences).toEqual({
      theme: "auto",
      statusline: true,
      keymap: "default",
      vimMode: false
    });
    expect(plan.diff).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: "terminalPreferences.theme",
        action: "add",
        proposed: "auto"
      }),
      expect.objectContaining({
        path: "terminalPreferences.statusline",
        action: "add",
        proposed: true
      }),
      expect.objectContaining({
        path: "setup.realtimePolicy",
        action: "add",
        proposed: "terminal-streaming-passive"
      }),
      expect.objectContaining({
        path: "setup.notificationPolicy",
        action: "add",
        proposed: "permissions-watch-on-demand"
      }),
      expect.objectContaining({
        path: "setup.smokePreference",
        action: "add",
        proposed: "local-no-secret"
      })
    ]));
    const rendered = formatSetupPlan(plan, false);
    expect(rendered).toContain("setup.realtimePolicy");
    expect(rendered).toContain("setup.notificationPolicy");
    expect(rendered).toContain("setup.smokePreference");
    expect(rendered).toContain("terminalPreferences.theme");
  });

  it("previews an answer-file setup plan without writing project config", () => {
    const workspace = makeWorkspace();
    const answerDir = path.join(workspace, ".omega");
    mkdirSync(answerDir, { recursive: true });
    const answerFile = path.join(answerDir, "setup.answers.json");
    writeFileSync(answerFile, JSON.stringify({
      backend: "echo",
      model: "fixture-plan",
      maxRetries: 4,
      setup: {
        projectInstructions: "Preview answer-file setup before apply.",
        commands: { test: "pnpm vitest setup-wizard.test.ts" },
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret",
        sandboxRoots: ["."]
      }
    }), "utf8");

    const plan = buildChatSetupAnswerFilePlan({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false,
      answers: ".omega/setup.answers.json",
      command: "/setup plan --answers .omega/setup.answers.json --json"
    });

    expect(plan).toMatchObject({
      protocol: "omega-chat-setup-plan/v0",
      ok: true,
      command: "/setup plan --answers .omega/setup.answers.json --json",
      writes: false,
      answers: {
        shape: "chat-config",
        source: answerFile,
        inline: false
      },
      proposedConfig: {
        backend: "echo",
        model: "fixture-plan",
        maxRetries: 4,
        setup: {
          projectInstructions: "Preview answer-file setup before apply.",
          realtimePolicy: "attach-on-demand",
          notificationPolicy: "permissions-watch-notify",
          smokePreference: "local-no-secret"
        }
      },
      next: "/setup apply --answers .omega/setup.answers.json --yes --json"
    });
    expect(plan.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "answers", ok: true, detail: answerFile })
    ]));
    expect(existsSync(path.join(workspace, ".omega", "chat.config.json"))).toBe(false);
    expect(formatSetupPlan(plan, false)).toContain("answers       ");
  });

  it("emits a deterministic first-run setup next receipt without writes or a model turn", () => {
    const workspace = makeWorkspace();

    const receipt = buildChatSetupNext({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      hasMcpServers: false,
      learningEnabled: true,
      preactionDeny: false
    });

    expect(receipt).toMatchObject({
      protocol: "omega-chat-setup-next/v0",
      ok: true,
      command: "/setup next --json",
      aliases: ["/onboarding --json", "/onboard --json"],
      inventory: {
        protocol: "omega-chat-setup-inventory/v0",
        entrypoint: "/setup",
        modeOrder: ["status", "next", "check", "bootstrap", "questions", "plan", "apply", "progress", "smoke", "verify", "wizard"],
        canonicalCommands: {
          status: "/setup status --json",
          next: "/setup next --json",
          check: "/setup check --json",
          bootstrap: "/setup bootstrap --json",
          questions: "/setup questions --json",
          plan: "/setup plan --json",
          apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
          progress: "/setup progress --json",
          smoke: "/setup smoke --json",
          verify: "/setup verify --json",
          wizard: "/setup wizard"
        },
        aliases: {
          entrypoints: ["/onboarding", "/onboard"],
          nextEntrypoints: ["/setup next --json", "/onboarding --json", "/onboard --json"],
          modeTokens: expect.objectContaining({
            bootstrap: ["bootstrap", "headless", "answer-file", "answers-file", "team-bootstrap", "script"],
            wizard: ["wizard", "start", "run", "guided"]
          })
        },
        scriptSequence: expectedSetupScriptSequence,
        releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
        firstRunStages: expect.arrayContaining([
          expect.objectContaining({ number: 1, id: "inspect", command: "/setup next --json", writes: false }),
          expect.objectContaining({ number: 3, id: "bootstrap", command: "/setup bootstrap --write --yes --json", writes: true, requiresConfirmation: true }),
          expect.objectContaining({ number: 5, id: "apply", command: "/setup apply --answers .omega/setup.answers.json --yes --json", writes: true, requiresConfirmation: true }),
          expect.objectContaining({ number: 7, id: "smoke", command: "/setup smoke --json", writes: false })
        ]),
        answerFilePath: ".omega/setup.answers.json",
        firstRunAutomation: expect.objectContaining({
          start: "/setup next --json",
          inspect: "/setup questions --json",
          bootstrap: "/setup bootstrap --json",
          dryRun: "/setup plan --answers .omega/setup.answers.json --json",
          apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
          check: "/setup check --json",
          verify: "/setup verify --json",
          smoke: "/setup smoke --json",
          progress: "/setup progress --json"
        }),
        safety: {
          deterministic: true,
          writesByDefault: false,
          startsServer: false,
          readsSecrets: false,
          liveNetworkByDefault: false,
          modelTurnByDefault: false,
          applyWritesProjectConfig: true,
          applyRequiresConfirmation: true,
          wizardWritesProjectConfig: true,
          liveSmokeRequiresExplicitFlag: "--live"
        }
      },
      commandReference: {
        protocol: "omega-chat-setup-command-reference/v0",
        entrypoint: "/setup",
        inventory: expect.objectContaining({
          protocol: "omega-chat-setup-inventory/v0",
          answerFilePath: ".omega/setup.answers.json"
        }),
        aliases: ["/onboarding", "/onboard"],
        nextEntrypoints: ["/setup next --json", "/onboarding --json", "/onboard --json"],
        modeOrder: ["status", "next", "check", "bootstrap", "questions", "plan", "apply", "progress", "smoke", "verify", "wizard"],
        aliasModeOrder: ["next", "bootstrap", "check", "questions", "plan", "apply", "progress", "smoke", "verify", "wizard"],
        modeAliases: expect.objectContaining({
          next: ["next", "guide", "quickstart", "start-here"],
          bootstrap: ["bootstrap", "headless", "answer-file", "answers-file", "team-bootstrap", "script"],
          progress: ["progress", "left", "remaining", "todo", "status-left"]
        }),
        valid: expect.arrayContaining(["/setup next", "/setup apply --answers <json-or-file> --yes", "/setup wizard", "/onboarding [next|bootstrap|check|questions|plan|apply|progress|smoke|verify|wizard]"]),
        examples: expect.arrayContaining(["/onboarding --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup progress --json", "/setup wizard"]),
        scriptSequence: expectedSetupScriptSequence,
        releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
        answerFileBootstrap: expect.objectContaining({
          protocol: "omega-chat-setup-answer-file-bootstrap/v0",
          answerFile: ".omega/setup.answers.json",
          commands: expect.objectContaining({
            dryRun: "/setup plan --answers .omega/setup.answers.json --json",
            apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
            check: "/setup check --json",
            verify: "/setup verify --json",
            smoke: "/setup smoke --json"
          }),
          safety: expect.objectContaining({
            dryRunWrites: false,
            applyRequiresConfirmation: true,
            liveNetworkByDefault: false,
            modelTurnByDefault: false
          })
        }),
        safeNextCommands: expect.arrayContaining([
          "/setup bootstrap --json",
          "/setup check --json",
          "/setup verify --json",
          "/setup smoke --json",
          "/setup plan --answers .omega/setup.answers.json --json"
        ])
      },
      answerFileBootstrap: expect.objectContaining({
        answerFile: ".omega/setup.answers.json",
        commands: expect.objectContaining({
          dryRun: "/setup plan --answers .omega/setup.answers.json --json",
          apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
          check: "/setup check --json",
          verify: "/setup verify --json",
          smoke: "/setup smoke --json"
        })
      }),
      safeNextCommands: expect.arrayContaining([
        "/setup bootstrap --json",
        "/setup check --json",
        "/setup verify --json",
        "/setup smoke --json",
        "/setup plan --answers .omega/setup.answers.json --json"
      ]),
      firstRunSummary: {
        protocol: "omega-chat-setup-first-run-summary/v0",
        mode: "terminal-first-run",
        status: "needs-project-config",
        exactNext: "/setup bootstrap --write --yes --json",
        path: expect.objectContaining({
          protocol: "omega-chat-setup-first-run-path/v0",
          name: "first-run onboarding path",
          mode: "receipt-only",
          status: "needs-project-config",
          phaseOrder: ["setup", "check", "verify", "smoke", "connect", "release"],
          nextCommand: "/setup bootstrap --write --yes --json",
          exactSequence: expectedFirstRunPathSequence,
          currentStep: expect.objectContaining({
            phase: "setup",
            command: "/setup bootstrap --write --yes --json",
            sequenceCommand: "/setup bootstrap --write --yes --json",
            sequencePosition: 2,
            writes: true,
            requiresConfirmation: true
          }),
          hiddenBackendWork: expect.objectContaining({
            disposition: "receipt-only-hidden"
          }),
          safety: expect.objectContaining({
            receiptOnly: true,
            runsCommands: false,
            writes: false,
            applyRequiresConfirmation: true,
            wizardRequiresConfirmation: true,
            backendRequiredWork: "receipt-only-hidden"
          })
        }),
        commands: {
          now: "/now --json",
          login: "/login --json",
          setupNext: "/setup next --json",
          questions: "/setup questions --json",
          smoke: "/setup smoke --json",
          connect: "/copy-context --json",
          terminalSetup: "/terminal-setup --json",
          home: "/home"
        },
        order: ["/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"],
        next: ["/setup bootstrap --write --yes --json", "/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"],
        safety: {
          deterministic: true,
          receiptOnly: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      firstRunChecklist: {
        protocol: "omega-chat-setup-first-run-checklist/v0",
        mode: "command-only-receipt",
        command: "/setup next --json",
        order: ["provider", "auth", "sandbox", "apps", "connect", "channels", "verify"],
        status: "needs-project-config",
        items: {
          provider: expect.objectContaining({ status: "next", command: "/setup bootstrap --write --yes --json", kind: "chat-command-only", execution: "not-run" }),
          auth: expect.objectContaining({ status: "done", command: "/setup smoke --json", kind: "chat-command-only", execution: "not-run" }),
          sandbox: expect.objectContaining({ status: "available", command: "/setup verify --json", kind: "chat-command-only", execution: "not-run" }),
          apps: expect.objectContaining({ status: "optional", command: "/apps --json", kind: "chat-command-only", execution: "not-run" }),
          connect: expect.objectContaining({ status: "optional", command: "/copy-context --json", kind: "chat-command-only", execution: "not-run" }),
          channels: expect.objectContaining({ status: "optional", command: "/copy-context --json", kind: "chat-command-only", execution: "not-run" }),
          verify: expect.objectContaining({ status: "available", command: "/setup verify --json", kind: "chat-command-only", execution: "not-run" })
        },
        safety: {
          deterministic: true,
          receiptOnly: true,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false,
          commandExecution: false,
          topLevelCommandNotRun: true
        },
        next: "/setup bootstrap --write --yes --json"
      },
      status: "needs-project-config",
      next: "/setup bootstrap --write --yes --json",
      safety: {
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(receipt.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "project-config",
        status: "next",
        command: "/setup bootstrap --write --yes --json",
        alternatives: ["/setup questions --json", "/setup bootstrap --json", "/setup plan --answers .omega/setup.answers.json --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup wizard"]
      }),
      expect.objectContaining({
        id: "provider",
        status: "done",
        command: "/models --json",
        detail: "echo / echo; local no-secret provider ready"
      }),
      expect.objectContaining({
        id: "tools",
        status: "optional",
        command: "/capabilities --json",
        alternatives: ["/tools --json", "/agents --json"]
      })
    ]));

    const parsed = JSON.parse(formatSetupNext(receipt, true)) as {
      setupNext: {
        protocol: string;
        command: string;
        aliases: string[];
        inventory: {
          protocol: string;
          canonicalCommands: Record<string, string>;
          aliases: { entrypoints: string[]; nextEntrypoints: string[]; modeTokens: Record<string, string[]> };
          scriptSequence: string[];
          releasePackageSequence: typeof CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE;
          firstRunStages: Array<{ number: number; id: string; command: string; writes: boolean; requiresConfirmation: boolean }>;
          answerFilePath: string;
          firstRunAutomation: { dryRun: string; apply: string; safeNextCommands: string[] };
          safety: { writesByDefault: boolean; readsSecrets: boolean; liveNetworkByDefault: boolean; modelTurnByDefault: boolean; liveSmokeRequiresExplicitFlag: string };
        };
        commandReference: {
          protocol: string;
          nextEntrypoints: string[];
          modeOrder: string[];
          scriptSequence: string[];
          releasePackageSequence: typeof CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE;
          safeNextCommands: string[];
        };
        answerFileBootstrap: { answerFile: string; commands: { dryRun: string; apply: string; check: string; verify: string; smoke: string } };
        safeNextCommands: string[];
        priority: {
          protocol: string;
          policy: string;
          next: string[];
          stages: Array<{ order: number; id: string; ownerCommand: string }>;
          safety: { modelTurn: boolean; liveNetwork: boolean; writes: boolean };
        };
        firstRunSummary: {
          protocol: string;
          exactNext: string;
          commands: { now: string; login: string; setupNext: string; questions: string; smoke: string; connect: string; terminalSetup: string; home: string };
          order: string[];
          next: string[];
          path: {
            protocol: string;
            phaseOrder: string[];
            nextCommand: string;
            exactSequence: string[];
            visibleSafeLocalCommands: string[];
            confirmedWriteCommands: string[];
            localCheckCommands: string[];
            currentStep: {
              phase: string;
              command: string;
              sequenceCommand: string;
              sequencePosition: number;
              writes: boolean;
              requiresConfirmation: boolean;
            };
            safety: {
              receiptOnly: boolean;
              runsCommands: boolean;
              writes: boolean;
              applyRequiresConfirmation: boolean;
              wizardRequiresConfirmation: boolean;
              backendRequiredWork: string;
            };
          };
          safety: { deterministic: boolean; receiptOnly: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        firstRunPath: {
          protocol: string;
          nextCommand: string;
          exactSequence: string[];
          currentStep: {
            phase: string;
            command: string;
            sequenceCommand: string;
            sequencePosition: number;
            writes: boolean;
            requiresConfirmation: boolean;
          };
        };
        firstRunChecklist: {
          protocol: string;
          mode: string;
          order: Array<"provider" | "auth" | "sandbox" | "apps" | "connect" | "channels" | "verify">;
          items: Record<"provider" | "auth" | "sandbox" | "apps" | "connect" | "channels" | "verify", { command: string; safety: { writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean; commandExecution: boolean; topLevelCommandNotRun: boolean } }>;
          safety: { deterministic: boolean; receiptOnly: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean; commandExecution: boolean; topLevelCommandNotRun: boolean };
          next: string;
        };
        next: string;
        safety: { modelTurn: boolean; writes: boolean };
      };
    };
    expect(parsed.setupNext.protocol).toBe("omega-chat-setup-next/v0");
    expect(parsed.setupNext.command).toBe("/setup next --json");
    expect(parsed.setupNext.aliases).toEqual(["/onboarding --json", "/onboard --json"]);
    expect(parsed.setupNext.inventory.protocol).toBe("omega-chat-setup-inventory/v0");
    expect(parsed.setupNext.inventory.canonicalCommands).toEqual({
      status: "/setup status --json",
      next: "/setup next --json",
      check: "/setup check --json",
      bootstrap: "/setup bootstrap --json",
      questions: "/setup questions --json",
      plan: "/setup plan --json",
      apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
      progress: "/setup progress --json",
      smoke: "/setup smoke --json",
      verify: "/setup verify --json",
      wizard: "/setup wizard"
    });
    expect(parsed.setupNext.inventory.aliases.entrypoints).toEqual(["/onboarding", "/onboard"]);
    expect(parsed.setupNext.inventory.aliases.nextEntrypoints).toEqual(["/setup next --json", "/onboarding --json", "/onboard --json"]);
    expect(parsed.setupNext.inventory.aliases.modeTokens.apply).toEqual(["apply", "write", "headless-apply"]);
    expect(parsed.setupNext.inventory.scriptSequence).toEqual(expectedSetupScriptSequence);
    expect(parsed.setupNext.inventory.releasePackageSequence).toEqual(CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE);
    expect(parsed.setupNext.inventory.firstRunStages).toEqual(expect.arrayContaining([
      expect.objectContaining({ number: 1, id: "inspect", command: "/setup next --json", writes: false }),
      expect.objectContaining({ number: 5, id: "apply", command: "/setup apply --answers .omega/setup.answers.json --yes --json", writes: true, requiresConfirmation: true }),
      expect.objectContaining({ number: 7, id: "smoke", command: "/setup smoke --json", writes: false })
    ]));
    expect(parsed.setupNext.inventory.answerFilePath).toBe(".omega/setup.answers.json");
    expect(parsed.setupNext.inventory.firstRunAutomation).toMatchObject({
      cockpit: "/now --json",
      dryRun: "/setup plan --answers .omega/setup.answers.json --json",
      apply: "/setup apply --answers .omega/setup.answers.json --yes --json"
    });
    expect(parsed.setupNext.inventory.firstRunAutomation.safeNextCommands).toEqual(expect.arrayContaining([
      "/setup check --json",
      "/setup verify --json",
      "/setup smoke --json"
    ]));
    expect(parsed.setupNext.inventory.safety).toMatchObject({
      writesByDefault: false,
      readsSecrets: false,
      liveNetworkByDefault: false,
      modelTurnByDefault: false,
      liveSmokeRequiresExplicitFlag: "--live"
    });
    expect(parsed.setupNext.commandReference.protocol).toBe("omega-chat-setup-command-reference/v0");
    expect(parsed.setupNext.commandReference.nextEntrypoints).toEqual(["/setup next --json", "/onboarding --json", "/onboard --json"]);
    expect(parsed.setupNext.commandReference.modeOrder).toEqual(["status", "next", "check", "bootstrap", "questions", "plan", "apply", "progress", "smoke", "verify", "wizard"]);
    expect(parsed.setupNext.commandReference.scriptSequence).toEqual(expectedSetupScriptSequence);
    expect(parsed.setupNext.commandReference.releasePackageSequence).toEqual(CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE);
    expect(parsed.setupNext.commandReference.safeNextCommands).toEqual(expect.arrayContaining([
      "/now --json",
      "/setup check --json",
      "/setup verify --json",
      "/setup smoke --json",
      "/setup plan --answers .omega/setup.answers.json --json"
    ]));
    expect(parsed.setupNext.answerFileBootstrap).toMatchObject({
      answerFile: ".omega/setup.answers.json",
      commands: {
        dryRun: "/setup plan --answers .omega/setup.answers.json --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
        check: "/setup check --json",
        verify: "/setup verify --json",
        smoke: "/setup smoke --json"
      }
    });
    expect(parsed.setupNext.safeNextCommands).toEqual(expect.arrayContaining([
      "/setup check --json",
      "/setup verify --json",
      "/setup smoke --json",
      "/setup plan --answers .omega/setup.answers.json --json"
    ]));
    expect(parsed.setupNext.priority).toMatchObject({
      protocol: "omega-chat-release-priority/v0",
      policy: "pm-ordered-release-slices",
      next: ["/instructions --json", "/components --json", "/activity --json", "/commands --json", "/release checklist --json"],
      stages: [
        expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
        expect.objectContaining({ order: 2, id: "required-components", ownerCommand: "/components --json" }),
        expect.objectContaining({ order: 3, id: "chat-ux", ownerCommand: "/activity --json" }),
        expect.objectContaining({ order: 4, id: "slash-commands", ownerCommand: "/commands --json" }),
        expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
      ],
      safety: { modelTurn: false, liveNetwork: false, writes: false }
    });
    expect(parsed.setupNext.firstRunChecklist).toMatchObject({
      protocol: "omega-chat-setup-first-run-checklist/v0",
      mode: "command-only-receipt",
      order: ["provider", "auth", "sandbox", "apps", "connect", "channels", "verify"],
      safety: {
        deterministic: true,
        receiptOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        commandExecution: false,
        topLevelCommandNotRun: true
      },
      next: "/setup bootstrap --write --yes --json"
    });
    expect(parsed.setupNext.firstRunChecklist.items.provider.command).toBe("/setup bootstrap --write --yes --json");
    expect(parsed.setupNext.firstRunChecklist.items.auth.command).toBe("/setup smoke --json");
    expect(parsed.setupNext.firstRunChecklist.items.sandbox.command).toBe("/setup verify --json");
    expect(parsed.setupNext.firstRunChecklist.items.apps.command).toBe("/apps --json");
    expect(parsed.setupNext.firstRunChecklist.items.connect.command).toBe("/copy-context --json");
    expect(parsed.setupNext.firstRunChecklist.items.channels.command).toBe("/copy-context --json");
    expect(parsed.setupNext.firstRunChecklist.items.verify.command).toBe("/setup verify --json");
    for (const itemId of parsed.setupNext.firstRunChecklist.order) {
      expect(parsed.setupNext.firstRunChecklist.items[itemId]?.safety).toEqual({
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        commandExecution: false,
        topLevelCommandNotRun: true
      });
    }
    expect(parsed.setupNext.safeNextCommands).not.toContain("/setup smoke --live --json");
    expect(parsed.setupNext.firstRunPath).toMatchObject({
      protocol: "omega-chat-setup-first-run-path/v0",
      nextCommand: "/setup bootstrap --write --yes --json",
      exactSequence: expectedFirstRunPathSequence,
      visibleSafeLocalCommands: expect.arrayContaining([
        "/setup questions --json",
        "/setup check --json",
        "/setup verify --json",
        "/copy-context --json"
      ]),
      confirmedWriteCommands: ["/setup bootstrap --write --yes --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup wizard"],
      localCheckCommands: ["/setup check --json", "/setup verify --json", "/setup smoke --json"],
      currentStep: {
        phase: "setup",
        command: "/setup bootstrap --write --yes --json",
        sequenceCommand: "/setup bootstrap --write --yes --json",
        sequencePosition: 2,
        writes: true,
        requiresConfirmation: true
      }
    });
    expect(parsed.setupNext.firstRunSummary.path).toMatchObject({
      protocol: "omega-chat-setup-first-run-path/v0",
      phaseOrder: ["setup", "check", "verify", "smoke", "connect", "release"],
      nextCommand: "/setup bootstrap --write --yes --json",
      exactSequence: expectedFirstRunPathSequence,
      safety: expect.objectContaining({
        receiptOnly: true,
        runsCommands: false,
        writes: false,
        backendRequiredWork: "receipt-only-hidden"
      })
    });
    expect(parsed.setupNext.firstRunSummary).toMatchObject({
      protocol: "omega-chat-setup-first-run-summary/v0",
      exactNext: "/setup bootstrap --write --yes --json",
      commands: {
        now: "/now --json",
        login: "/login --json",
        setupNext: "/setup next --json",
        questions: "/setup questions --json",
        smoke: "/setup smoke --json",
        connect: "/copy-context --json",
        terminalSetup: "/terminal-setup --json",
        home: "/home"
      },
      order: ["/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"],
      next: ["/setup bootstrap --write --yes --json", "/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"],
      safety: expect.objectContaining({
        deterministic: true,
        receiptOnly: true,
        runsCommands: false,
        modelTurn: false
      })
    });
    expect(parsed.setupNext.next).toBe("/setup bootstrap --write --yes --json");
    expect(parsed.setupNext.safety).toMatchObject({ writes: false, modelTurn: false });
    const human = formatSetupNext(receipt, false);
    expect(human).toContain("Setup — ");
    expect(human).toContain("Next: /setup bootstrap --write --yes --json");
    expect(human).toContain("Why: project chat setup has not been written; create the no-secret answer file, review the plan, then apply or use the wizard");
    expect(human).toContain("/setup wizard walks you through it");
    expect(human).toContain("Details: /setup next --json has the full setup report.");
    // The full command runbook (paths, headless flow, checklists, safety matrix) stays in the JSON
    // receipt only — the human card is the ≤7-line summary above.
    expect(human).not.toContain("setup next:");
    expect(human).not.toContain("receipt-only");
  });

  it("exposes the full setup and onboarding proof command contract", () => {
    expect(CHAT_SETUP_INVENTORY).toBe(CHAT_SETUP_COMMAND_REFERENCE.inventory);
    expect(CHAT_SETUP_INVENTORY.canonicalCommands).toEqual({
      status: "/setup status --json",
      next: "/setup next --json",
      check: "/setup check --json",
      bootstrap: "/setup bootstrap --json",
      questions: "/setup questions --json",
      plan: "/setup plan --json",
      apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
      progress: "/setup progress --json",
      smoke: "/setup smoke --json",
      verify: "/setup verify --json",
      wizard: "/setup wizard"
    });
    expect(CHAT_SETUP_INVENTORY.answerFilePath).toBe(".omega/setup.answers.json");
    expect(CHAT_SETUP_INVENTORY.firstRunAutomation.safeNextCommands).toEqual(expect.arrayContaining([
      "/now --json",
      "/setup next --json",
      "/setup progress --json",
      "/setup questions --json",
      "/setup bootstrap --json",
      "/setup plan --answers .omega/setup.answers.json --json"
    ]));
    expect(CHAT_SETUP_INVENTORY.safety).toEqual({
      deterministic: true,
      writesByDefault: false,
      startsServer: false,
      readsSecrets: false,
      liveNetworkByDefault: false,
      modelTurnByDefault: false,
      applyWritesProjectConfig: true,
      applyRequiresConfirmation: true,
      wizardWritesProjectConfig: true,
      liveSmokeRequiresExplicitFlag: "--live"
    });
    expect(CHAT_SETUP_COMMAND_REFERENCE.proofCommands).toEqual(expectedSetupProofCommands);
    expect(CHAT_SETUP_COMMAND_REFERENCE.routeInspectionCommands).toEqual(expectedSetupRouteInspectionCommands);
    expect(CHAT_SETUP_COMMAND_REFERENCE.scriptSequence).toEqual(expectedSetupScriptSequence);
    expect(CHAT_SETUP_COMMAND_REFERENCE.releasePackageSequence).toEqual(CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE);
    expect(CHAT_SETUP_COMMAND_REFERENCE.scriptSequence.indexOf("/setup apply --answers .omega/setup.answers.json --yes --json")).toBeLessThan(
      CHAT_SETUP_COMMAND_REFERENCE.scriptSequence.indexOf("/setup check --json")
    );
    expect(CHAT_SETUP_COMMAND_REFERENCE.scriptSequence.indexOf("/setup check --json")).toBeLessThan(
      CHAT_SETUP_COMMAND_REFERENCE.scriptSequence.indexOf("/setup verify --json")
    );
  });

  it("points setup next at verification when local no-secret echo config is present", () => {
    const workspace = makeWorkspace();

    const receipt = buildChatSetupNext({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {
        backend: "echo",
        model: "fixture-capture",
        setup: {
          completedAt: "2026-06-19T00:00:00.000Z",
          projectId: "test-project",
          smokePreference: "local-no-secret"
        }
      },
      backend: "echo",
      model: "fixture-capture",
      hasMcpServers: false,
      learningEnabled: true,
      preactionDeny: false
    });

    expect(receipt).toMatchObject({
      status: "ready-to-verify",
      backend: "echo",
      model: "fixture-capture",
      next: "/setup verify --json",
      firstRunChecklist: expect.objectContaining({
        next: "/setup verify --json",
        items: expect.objectContaining({
          sandbox: expect.objectContaining({ status: "next", command: "/setup verify --json" }),
          verify: expect.objectContaining({ status: "next", command: "/setup verify --json" })
        })
      })
    });
    expect(receipt.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "project-config", status: "done" }),
      expect.objectContaining({
        id: "provider",
        status: "done",
        command: "/models --json",
        detail: "echo / fixture-capture; local no-secret provider ready"
      }),
      expect.objectContaining({ id: "safety", status: "next", command: "/setup verify --json" })
    ]));
  });

  it("keeps setup next on provider credentials when a Connect backend is selected without credentials", () => {
    const workspace = makeWorkspace();

    const receipt = buildChatSetupNext({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {
        setup: {
          completedAt: "2026-06-19T00:00:00.000Z",
          projectId: "test-project"
        }
      },
      backend: "openai",
      model: "gpt-4.1",
      hasMcpServers: true,
      learningEnabled: false,
      preactionDeny: true
    });

    expect(receipt).toMatchObject({
      status: "needs-provider",
      backend: "openai",
      model: "gpt-4.1",
      providerReadiness: {
        backendSelected: true,
        credentialRequired: true,
        credentialReady: false,
        detail: "OPENAI_API_KEY not present in this chat environment and no stored openai credential found",
        next: "omega setup"
      },
      next: "omega setup",
      firstRunChecklist: expect.objectContaining({
        next: "omega setup",
        items: expect.objectContaining({
          auth: expect.objectContaining({ status: "next", command: "omega setup", kind: "operator-command" }),
          apps: expect.objectContaining({ status: "done", command: "/apps --json" }),
          connect: expect.objectContaining({ status: "done", command: "/copy-context --json" })
        })
      })
    });
    expect(receipt.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "project-config", status: "done" }),
      expect.objectContaining({
        id: "provider",
        status: "next",
        command: "omega setup",
        detail: "provider backend is selected; credential is not ready: OPENAI_API_KEY not present in this chat environment and no stored openai credential found"
      }),
      expect.objectContaining({ id: "safety", status: "available", command: "/setup verify --json" }),
      expect.objectContaining({ id: "tools", status: "done", alternatives: ["/tools --json"] })
    ]));
    const human = formatSetupNext(receipt, false);
    expect(human).toContain("Next: omega setup");
    expect(human).toContain("Why: provider backend is selected; credential is not ready");
  });

  it("points setup next at verification once project config, provider, and stored credentials are present", () => {
    const workspace = makeWorkspace();

    const receipt = buildChatSetupNext({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {
        setup: {
          completedAt: "2026-06-19T00:00:00.000Z",
          projectId: "test-project"
        }
      },
      backend: "openai",
      model: "gpt-4.1",
      hasMcpServers: true,
      learningEnabled: false,
      preactionDeny: true,
      storedCredentialBackends: ["openai"]
    });

    expect(receipt).toMatchObject({
      status: "ready-to-verify",
      providerReadiness: {
        backendSelected: true,
        credentialRequired: true,
        credentialReady: true,
        detail: "openai stored credential present (value redacted)"
      },
      next: "/setup verify --json"
    });
    expect(receipt.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "provider", status: "done", command: "/models --json" }),
      expect.objectContaining({ id: "safety", status: "next", command: "/setup verify --json" })
    ]));
  });

  it("emits the canonical headless setup question schema and answers template", () => {
    const workspace = makeWorkspace();

    const receipt = buildChatSetupQuestions({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false
    });

    expect(receipt).toMatchObject({
      protocol: "omega-chat-setup-questions/v0",
      answersShape: "chat-config",
      inventory: expect.objectContaining({
        protocol: "omega-chat-setup-inventory/v0",
        canonicalCommands: expect.objectContaining({
          questions: "/setup questions --json",
          apply: "/setup apply --answers .omega/setup.answers.json --yes --json"
        }),
        answerFilePath: ".omega/setup.answers.json",
        safety: expect.objectContaining({
          writesByDefault: false,
          readsSecrets: false,
          liveNetworkByDefault: false,
          modelTurnByDefault: false
        })
      }),
      headlessCommand: "/setup plan --answers <json-or-file> --json",
      headlessApplyCommand: "/setup apply --answers <json-or-file> --yes --json",
      answerFileBootstrap: {
        protocol: "omega-chat-setup-answer-file-bootstrap/v0",
        answerFile: ".omega/setup.answers.json",
        commands: {
          inspect: "/setup questions --json",
          dryRun: "/setup plan --answers .omega/setup.answers.json --json",
          apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
          check: "/setup check --json",
          progress: "/setup progress --json",
          verify: "/setup verify --json",
          smoke: "/setup smoke --json"
        },
        safety: {
          dryRunWrites: false,
          applyRequiresConfirmation: true,
          startsServer: false,
          readsSecrets: false,
          liveNetworkByDefault: false,
          modelTurnByDefault: false
        }
      },
      configurationGuide: {
        protocol: "omega-chat-setup-configuration-guide/v0",
        sourceCommand: "/setup questions --json",
        covers: ["provider", "tools", "memory", "connections", "safety"],
        safety: {
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        },
        next: "/setup plan --answers <json-or-file> --json"
      },
      safety: {
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      },
      questionGroups: [
        { group: "provider", count: 6, required: 4, optional: 2 },
        { group: "terminal", count: 5, required: 4, optional: 1 },
        { group: "memory", count: 1, required: 1, optional: 0 },
        { group: "safety", count: 2, required: 2, optional: 0 },
        { group: "identity", count: 1, required: 1, optional: 0 },
        { group: "project", count: 4, required: 0, optional: 4 },
        { group: "tools", count: 1, required: 0, optional: 1 },
        { group: "team", count: 1, required: 0, optional: 1 },
        { group: "realtime", count: 2, required: 0, optional: 2 },
        { group: "verification", count: 3, required: 2, optional: 1 }
      ],
      answersTemplate: {
        backend: "echo",
        model: "echo",
        terminalPreferences: {
          theme: "auto",
          statusline: true,
          keymap: "default",
          vimMode: false
        },
        setup: {
          projectId: "test-project",
          realtimePolicy: "terminal-streaming-passive",
          notificationPolicy: "permissions-watch-on-demand",
          smokePreference: "local-no-secret"
        }
      }
    });
    expect(receipt.answersTemplate.setup?.completedAt).toBeUndefined();
    expect(receipt.questions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: "backend",
        prompt: "Provider/backend",
        configPath: "backend",
        choices: expect.arrayContaining(["echo", "gateway", "anthropic", "openai", "google", "openrouter"])
      }),
      expect.objectContaining({ key: "terminalTheme", group: "terminal", configPath: "terminalPreferences.theme", choices: ["auto", "plain", "color"] }),
      expect.objectContaining({ key: "terminalStatusline", group: "terminal", configPath: "terminalPreferences.statusline" }),
      expect.objectContaining({ key: "terminalKeymap", group: "terminal", configPath: "terminalPreferences.keymap", choices: ["default", "vim"] }),
      expect.objectContaining({ key: "terminalVimMode", group: "terminal", configPath: "terminalPreferences.vimMode" }),
      expect.objectContaining({ key: "sandboxRoots", type: "string-list", configPath: "setup.sandboxRoots" }),
      expect.objectContaining({ key: "realtimePolicy", configPath: "setup.realtimePolicy" }),
      expect.objectContaining({ key: "notificationPolicy", configPath: "setup.notificationPolicy" }),
      expect.objectContaining({ key: "smokePreference", configPath: "setup.smokePreference", choices: ["local-no-secret", "live-explicit", "skip"] }),
      expect.objectContaining({ key: "writeConfig", type: "control", defaultValue: "no" })
    ]));
    expect(receipt.configurationGuide.sections).toEqual([
      expect.objectContaining({
        id: "provider",
        configPaths: ["backend", "model", "maxRetries", "tokenBudget", "costBudgetUsd"],
        answerKeys: ["backend", "model", "maxRetries", "tokenBudget", "costBudgetUsd"],
        inspectCommands: ["/models --json", "/setup next --json", "/setup smoke --json"],
        configureCommands: [
          "omega setup",
          "/setup plan --answers <json-or-file> --json",
          "/setup apply --answers <json-or-file> --yes --json"
        ],
        current: ["backend=echo", "model=echo", "credentialRequired=false", "credentialEnv=none"],
        secretPolicy: "No provider credential value is needed for this backend.",
        next: "/setup smoke --json"
      }),
      expect.objectContaining({
        id: "tools",
        configPaths: ["mcpServers", "mcpServers[].authTokenEnv", "setup.mcpPolicy"],
        answerKeys: ["mcpPolicy"],
        inspectCommands: ["/capabilities --json", "/tools --json", "/mcp --json", "/mcp list --json"],
        current: ["mcpPolicy=none-yet", "hasMcpServers=false"],
        secretPolicy: "Use authTokenEnv or env variable names for tool credentials; do not put token values in chat config or setup answers.",
        next: "/capabilities --json"
      }),
      expect.objectContaining({
        id: "memory",
        configPaths: ["learning"],
        answerKeys: ["learning"],
        inspectCommands: ["/memory --json", "/learned --json", "/memory search chat --json"],
        current: ["learning=true"],
        next: "/memory --json"
      }),
      expect.objectContaining({
        id: "connections",
        configPaths: ["setup.realtimePolicy", "setup.notificationPolicy", "setup.smokePreference"],
        answerKeys: ["realtimePolicy", "notificationPolicy", "smokePreference"],
        inspectCommands: ["/copy-context --json", "/handoff --json"],
        current: [
          "realtimePolicy=terminal-streaming-passive",
          "notificationPolicy=permissions-watch-on-demand",
          "smokePreference=local-no-secret"
        ],
        secretPolicy: "First-run setup only emits local manual-paste handoff receipts; live delivery, cloud setup, browser auth, and realtime probes stay hidden.",
        next: "/copy-context --json"
      }),
      expect.objectContaining({
        id: "safety",
        configPaths: ["preactionDeny", "setup.sandboxRoots", "setup.verification", "setup.smokePreference"],
        answerKeys: ["preactionDeny", "sandboxRoots", "verification", "smokePreference"],
        inspectCommands: ["/permissions --json", "/setup verify --json", "/setup smoke --json"],
        current: ["preactionDeny=false", "sandboxRootCount=1", "smokePreference=local-no-secret"],
        next: "/setup verify --json"
      })
    ]);

    const parsed = JSON.parse(formatSetupQuestions(receipt, true)) as {
      setupQuestions: {
        protocol: string;
        inventory: { protocol: string; answerFilePath: string; canonicalCommands: Record<string, string> };
        headlessApplyCommand: string;
        answerFileBootstrap: { answerFile: string; commands: { check: string; verify: string; smoke: string } };
        questionGroups: Array<{ group: string; count: number; required: number; optional: number }>;
        configurationGuide: {
          protocol: string;
          covers: string[];
          sections: Array<{ id: string; secretPolicy: string; current: string[] }>;
          safety: { readsSecrets: boolean; modelTurn: boolean };
        };
      };
    };
    expect(parsed.setupQuestions.protocol).toBe("omega-chat-setup-questions/v0");
    expect(parsed.setupQuestions.inventory).toMatchObject({
      protocol: "omega-chat-setup-inventory/v0",
      answerFilePath: ".omega/setup.answers.json",
      canonicalCommands: {
        questions: "/setup questions --json",
        bootstrap: "/setup bootstrap --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json"
      }
    });
    expect(parsed.setupQuestions.headlessApplyCommand).toBe("/setup apply --answers <json-or-file> --yes --json");
    expect(parsed.setupQuestions.answerFileBootstrap).toMatchObject({
      answerFile: ".omega/setup.answers.json",
      commands: {
        check: "/setup check --json",
        verify: "/setup verify --json",
        smoke: "/setup smoke --json"
      }
    });
    expect(parsed.setupQuestions.questionGroups).toEqual(expect.arrayContaining([
      { group: "provider", count: 6, required: 4, optional: 2 },
      { group: "terminal", count: 5, required: 4, optional: 1 },
      { group: "verification", count: 3, required: 2, optional: 1 }
    ]));
    expect(parsed.setupQuestions.configurationGuide.protocol).toBe("omega-chat-setup-configuration-guide/v0");
    expect(parsed.setupQuestions.configurationGuide.covers).toEqual(["provider", "tools", "memory", "connections", "safety"]);
    expect(parsed.setupQuestions.configurationGuide.sections.find((section) => section.id === "provider")?.current).toEqual([
      "backend=echo",
      "model=echo",
      "credentialRequired=false",
      "credentialEnv=none"
    ]);
    expect(parsed.setupQuestions.configurationGuide.sections.every((section) => !/secret-value|redacted-fixture/.test(section.secretPolicy))).toBe(true);
    expect(parsed.setupQuestions.configurationGuide.safety).toMatchObject({ readsSecrets: false, modelTurn: false });
    expect(formatSetupQuestions(receipt, false)).toContain("/setup plan --answers <json-or-file> --json");
    expect(formatSetupQuestions(receipt, false)).toContain("/setup apply --answers <json-or-file> --yes --json");
    expect(formatSetupQuestions(receipt, false)).toContain("answer file    .omega/setup.answers.json");
    expect(formatSetupQuestions(receipt, false)).toContain("receipt-only   this command reports fields and defaults; it does not write config");
    expect(formatSetupQuestions(receipt, false)).toContain("scope          26 fields across 10 groups");
    expect(formatSetupQuestions(receipt, false)).toContain("- provider: 6 fields / 4 required");
    expect(formatSetupQuestions(receipt, false)).toContain(" 2. Review questions");
    expect(formatSetupQuestions(receipt, false)).toContain("exact next     /setup plan --answers <json-or-file> --json");
    expect(formatSetupQuestions(receipt, false)).toContain("config guide   provider | tools | memory | connections | safety");
    expect(formatSetupQuestions(receipt, false)).toContain("safety        writes=false secrets=false live=false model=false");
  });

  it("emits a no-turn setup bootstrap receipt with answer-file commands", () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const workspace = makeWorkspace();

    const receipt = buildChatSetupBootstrap({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false
    });

    expect(receipt).toMatchObject({
      protocol: "omega-chat-setup-bootstrap/v0",
      command: "/setup bootstrap --json",
      aliases: ["/onboarding bootstrap --json", "/onboard bootstrap --json"],
      inventory: expect.objectContaining({
        protocol: "omega-chat-setup-inventory/v0",
        canonicalCommands: expect.objectContaining({
          bootstrap: "/setup bootstrap --json",
          questions: "/setup questions --json"
        }),
        firstRunAutomation: expect.objectContaining({
          dryRun: "/setup plan --answers .omega/setup.answers.json --json"
        })
      }),
      answerFile: {
        path: ".omega/setup.answers.json",
        absolutePath: path.join(workspace, ".omega", "setup.answers.json"),
        shape: "chat-config",
        questionCount: 26
      },
      commands: {
        inspect: "/setup questions --json",
        dryRun: "/setup plan --answers .omega/setup.answers.json --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
        check: "/setup check --json",
        verify: ["/setup progress --json", "/setup verify --json", "/setup smoke --json"],
        accept: ["/readiness --json", "/workflow m1 --json", "/acceptance --json", "/release --json"],
        handoff: CHAT_MANUAL_HANDOFF_COMMANDS
      },
      releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
      safety: {
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      },
      configurationGuide: expect.objectContaining({
        protocol: "omega-chat-setup-configuration-guide/v0",
        covers: ["provider", "tools", "memory", "connections", "safety"]
      }),
      next: "/setup plan --answers .omega/setup.answers.json --json"
    });
    expect(receipt.answerFile.template.setup).toMatchObject({
      projectId: "test-project",
      smokePreference: "local-no-secret"
    });
    expect(receipt.answerFile.template.terminalPreferences).toEqual({
      theme: "auto",
      statusline: true,
      keymap: "default",
      vimMode: false
    });
    expect(receipt.commands.sequence).toEqual([
      "/setup questions --json",
      "/setup plan --answers .omega/setup.answers.json --json",
      "/setup apply --answers .omega/setup.answers.json --yes --json",
      "/setup check --json",
      "/setup progress --json",
      "/setup verify --json",
      "/setup smoke --json",
      "/copy-context --json",
      "/readiness --json",
      "/workflow m1 --json",
      "/acceptance --json",
      "/release --json",
      "/release run --json",
      "/release evidence --json",
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json",
      "/copy-context --json",
      ...CHAT_MANUAL_HANDOFF_COMMANDS.slice(1)
    ]);

    const parsed = JSON.parse(formatSetupBootstrap(receipt, true)) as {
      setupBootstrap: {
        protocol: string;
        inventory: { protocol: string; answerFilePath: string; firstRunAutomation: { start: string; dryRun: string } };
        answerFile: { path: string };
        commands: { dryRun: string; apply: string; check: string; verify: string[]; handoff: string[] };
        releasePackageSequence: typeof CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE;
        configurationGuide: { protocol: string; sections: Array<{ id: string; current: string[] }> };
      };
    };
    expect(parsed.setupBootstrap.protocol).toBe("omega-chat-setup-bootstrap/v0");
    expect(parsed.setupBootstrap.inventory).toMatchObject({
      protocol: "omega-chat-setup-inventory/v0",
      answerFilePath: ".omega/setup.answers.json",
      firstRunAutomation: {
        start: "/setup next --json",
        dryRun: "/setup plan --answers .omega/setup.answers.json --json"
      }
    });
    expect(parsed.setupBootstrap.answerFile.path).toBe(".omega/setup.answers.json");
    expect(parsed.setupBootstrap.commands.dryRun).toBe("/setup plan --answers .omega/setup.answers.json --json");
    expect(parsed.setupBootstrap.commands.apply).toBe("/setup apply --answers .omega/setup.answers.json --yes --json");
    expect(parsed.setupBootstrap.commands.check).toBe("/setup check --json");
    expect(parsed.setupBootstrap.commands.verify).toEqual(["/setup progress --json", "/setup verify --json", "/setup smoke --json"]);
    expect(parsed.setupBootstrap.commands.handoff).toEqual(CHAT_MANUAL_HANDOFF_COMMANDS);
    expect(parsed.setupBootstrap.releasePackageSequence).toEqual(CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE);
    expect(parsed.setupBootstrap.configurationGuide.protocol).toBe("omega-chat-setup-configuration-guide/v0");
    expect(parsed.setupBootstrap.configurationGuide.sections.find((section) => section.id === "safety")?.current).toEqual([
      "preactionDeny=false",
      "sandboxRootCount=1",
      "smokePreference=local-no-secret"
    ]);
    const human = formatSetupBootstrap(receipt, false);
    expect(human).toContain("setup bootstrap:");
    expect(human).toContain("answer file    .omega/setup.answers.json");
    expect(human).toContain("receipt-only   default bootstrap is read-only; answer-file write needs --write --yes");
    expect(human).toContain(" 3. Bootstrap answers");
    expect(human).toContain(" 5. Apply reviewed setup");
    expect(human).toContain("exact next     /setup plan --answers .omega/setup.answers.json --json");
    expect(human).toContain("config guide   provider | tools | memory | connections | safety");
    expect(human).toContain("check          /setup check --json");
    expect(human).toContain("release seq    /release package --json -> releasePackage.finalSequence (omega-chat-m1-release-package-sequence/v0)");
    expect(human).toContain("no writes | no server start | no secret reads | no live network | no model turn");
  });

  it("applies a reviewed answer file from chat without a model turn or shell apply command", async () => {
    const workspace = makeWorkspace();
    const answerDir = path.join(workspace, ".omega");
    const answerFile = path.join(answerDir, "setup.answers.json");
    mkdirSync(answerDir, { recursive: true });
    writeFileSync(answerFile, JSON.stringify({
      backend: "echo",
      model: "fixture-apply",
      maxRetries: 3,
      plain: true,
      terminalPreferences: {
        title: "Apply test",
        theme: "plain",
        statusline: false,
        keymap: "vim",
        vimMode: true
      },
      setup: {
        projectId: "test-project",
        projectInstructions: "Run focused setup tests.",
        commands: { test: "pnpm vitest setup-wizard.test.ts" },
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret",
        sandboxRoots: ["."]
      }
    }), "utf8");

    const receipt = await buildChatSetupApply({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false,
      answers: ".omega/setup.answers.json",
      yes: true,
      command: "/setup apply --answers .omega/setup.answers.json --yes --json",
      mcpNotes: [],
      mcpToolCount: 0,
      sandboxReadFile: async (target) => {
        if (target === ".env") {
          throw new Error("protected path denied by anti-leak policy");
        }
        return "";
      }
    });

    expect(receipt).toMatchObject({
      protocol: "omega-chat-setup-apply/v0",
      ok: true,
      command: "/setup apply --answers .omega/setup.answers.json --yes --json",
      writes: true,
      wrote: true,
      project: "test-project",
      workspace,
      file: path.join(workspace, ".omega", "chat.config.json"),
      answers: {
        shape: "chat-config",
        source: answerFile,
        inline: false
      },
      safety: {
        writesProjectConfig: true,
        applyRequiresConfirmation: true,
        confirmed: true,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        restartRequired: true,
        currentProcessKeepsRuntime: true
      },
      verify: expect.objectContaining({ protocol: "omega-chat-setup-verify/v0", ok: true }),
      smoke: expect.objectContaining({ protocol: "omega-chat-setup-smoke/v0", ok: true }),
      next: "/setup progress --json"
    });
    expect(receipt.config).toMatchObject({
      backend: "echo",
      model: "fixture-apply",
      maxRetries: 3,
      plain: true,
      terminalPreferences: {
        title: "Apply test",
        theme: "plain",
        statusline: false,
        keymap: "vim",
        vimMode: true
      },
      setup: {
        projectId: "test-project",
        projectInstructions: "Run focused setup tests.",
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret",
        sandboxRoots: ["."]
      }
    });
    expect(receipt.config?.setup?.completedAt).toEqual(expect.any(String));
    expect(receipt.verification).toEqual(expect.arrayContaining([
      "config-parse",
      "chat-config-load",
      "setup-metadata",
      "realtime-policy",
      "notification-policy",
      "smoke-preference",
      "terminal-preferences",
      "sandbox-policy-present"
    ]));
    const raw = JSON.parse(readFileSync(path.join(workspace, ".omega", "chat.config.json"), "utf8")) as ChatConfig;
    expect(raw.setup?.completedAt).toEqual(expect.any(String));
    expect(raw.setup?.projectInstructions).toBe("Run focused setup tests.");
    const json = JSON.parse(formatSetupApply(receipt, true)) as {
      setupApply: {
        protocol: string;
        safety: { confirmed: boolean; readsSecrets: boolean; modelTurn: boolean };
      };
    };
    expect(json.setupApply.protocol).toBe("omega-chat-setup-apply/v0");
    expect(json.setupApply.safety).toMatchObject({ confirmed: true, readsSecrets: false, modelTurn: false });
    const human = formatSetupApply(receipt, false);
    expect(human).toContain("setup apply: wrote project config");
    expect(human).toContain("receipt       omega-chat-setup-apply/v0");
    expect(human).toContain("command       /setup apply --answers .omega/setup.answers.json --yes --json");
    expect(human).toContain("safety        writes=true confirmed=true secrets=false live=false model=false");
  });

  it("does not write setup apply receipts without explicit yes confirmation", async () => {
    const workspace = makeWorkspace();
    const answerDir = path.join(workspace, ".omega");
    mkdirSync(answerDir, { recursive: true });
    writeFileSync(path.join(answerDir, "setup.answers.json"), JSON.stringify({
      backend: "echo",
      model: "fixture-apply",
      setup: {
        projectInstructions: "Do not write without yes.",
        smokePreference: "local-no-secret"
      }
    }), "utf8");

    const receipt = await buildChatSetupApply({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false,
      answers: ".omega/setup.answers.json",
      yes: false,
      command: "/setup apply --answers .omega/setup.answers.json --json",
      mcpNotes: [],
      mcpToolCount: 0,
      sandboxReadFile: async (target) => {
        if (target === ".env") {
          throw new Error("protected path denied by anti-leak policy");
        }
        return "";
      }
    });

    expect(receipt).toMatchObject({
      protocol: "omega-chat-setup-apply/v0",
      ok: false,
      wrote: false,
      reason: "setup_apply_not_confirmed",
      safety: {
        writesProjectConfig: false,
        applyRequiresConfirmation: true,
        confirmed: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      },
      next: "rerun /setup apply --answers .omega/setup.answers.json --yes --json"
    });
    expect(existsSync(path.join(workspace, ".omega", "chat.config.json"))).toBe(false);
  });

  it("writes realtime and notification policies from deterministic wizard answers", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const workspace = makeWorkspace();
    const writes: string[] = [];

    const result = await runChatSetupWizard({
      write: (value) => writes.push(value),
      answerSource: answerLines([
        "openai",
        "gpt-4.1",
        "4",
        "no",
        "M1 terminal",
        "plain",
        "off",
        "vim",
        "on",
        "yes",
        "yes",
        "90000",
        "7.25",
        "Run deterministic setup tests.",
        "pnpm build",
        "pnpm vitest",
        "pnpm lint",
        "configured",
        "manual-researcher-coder",
        "., packages/cli",
        "attach-on-demand",
        "permissions-watch-notify",
        "live-explicit",
        "yes",
        "yes"
      ]),
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false
    });

    expect(result.protocol).toBe("omega-chat-setup-wizard-result/v0");
    expect(result.ok).toBe(true);
    expect(result.wrote).toBe(true);
    expect(result.next).toBe("/exit then omega chat");
    expect(result.verification).toEqual(expect.arrayContaining(["realtime-policy", "notification-policy", "smoke-preference", "terminal-preferences"]));
    expect(result.safety).toEqual({
      writesProjectConfig: true,
      readsSecrets: false,
      modelTurn: false,
      startsServer: false,
      liveNetwork: false,
      restartRequired: true,
      currentProcessKeepsRuntime: true
    });
    expect(result.commands).toEqual({
      retry: ["/setup wizard", "/setup plan", "/setup questions --json"],
      restart: ["/exit", "omega chat"],
      verify: ["/setup progress --json", "/setup next --json", "/setup check --json", "/setup verify --json"],
      smoke: ["/setup smoke --json", "/setup smoke --live --json"],
      connect: ["/copy-context --json", "/handoff --json"],
      accept: ["/readiness --json", "/workflow m1 --json", "/acceptance --json", "/release --json"],
      handoff: CHAT_MANUAL_HANDOFF_COMMANDS,
      sequence: [
        "/exit",
        "omega chat",
        "/setup progress --json",
        "/setup next --json",
        "/setup check --json",
        "/setup verify --json",
        "/setup smoke --json",
        "/setup smoke --live --json",
        "/copy-context --json",
        "/handoff --json",
        "/readiness --json",
        "/workflow m1 --json",
        "/acceptance --json",
        "/release --json",
        "/release run --json",
        "/release evidence --json",
        "/release package --json",
        "/release package-proof --json",
        "/release package-evidence --json",
        "/copy-context --json",
        ...CHAT_MANUAL_HANDOFF_COMMANDS.slice(1)
      ]
    });
    expect(result.releasePackageSequence).toEqual(CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE);
    expect(result.config?.setup).toMatchObject({
      realtimePolicy: "attach-on-demand",
      notificationPolicy: "permissions-watch-notify",
      smokePreference: "live-explicit",
      sandboxRoots: [".", "packages/cli"]
    });
    expect(result.config?.terminalPreferences).toEqual({
      title: "M1 terminal",
      theme: "plain",
      statusline: false,
      keymap: "vim",
      vimMode: true
    });
    const raw = JSON.parse(readFileSync(path.join(workspace, ".omega", "chat.config.json"), "utf8")) as {
      terminalPreferences?: {
        title?: string;
        theme?: string;
        statusline?: boolean;
        keymap?: string;
        vimMode?: boolean;
      };
      setup: {
        realtimePolicy?: string;
        notificationPolicy?: string;
        smokePreference?: string;
      };
    };
    expect(raw.setup.realtimePolicy).toBe("attach-on-demand");
    expect(raw.setup.notificationPolicy).toBe("permissions-watch-notify");
    expect(raw.setup.smokePreference).toBe("live-explicit");
    expect(raw.terminalPreferences).toEqual({
      title: "M1 terminal",
      theme: "plain",
      statusline: false,
      keymap: "vim",
      vimMode: true
    });
    const promptText = writes.join("");
    expect(promptText).toContain("Numbered flow:");
    expect(promptText).toContain("1. Inspect setup -> /setup next --json");
    expect(promptText).toContain("5. Apply reviewed setup -> /setup apply --answers .omega/setup.answers.json --yes --json");
    expect(promptText).toContain("stage 1/5: Provider and runtime");
    expect(promptText).toContain("stage 2/5: Terminal experience");
    expect(promptText).toContain("stage 5/5: Verification and write confirmation");
    expect(promptText).toContain("Terminal theme");
    expect(promptText).toContain("Compact statusline");
    expect(promptText).toContain("Terminal keymap");
    expect(promptText).toContain("Vim mode");
    expect(promptText).toContain("Realtime/session policy");
    expect(promptText).toContain("Notification policy");
    expect(promptText).toContain("Setup smoke preference");
    const rendered = formatSetupWizardResult(result);
    expect(rendered).toContain("receipt       omega-chat-setup-wizard-result/v0");
    expect(rendered).toContain("exact next    /exit then omega chat");
    expect(rendered).toContain("restart      /exit | omega chat");
    expect(rendered).toContain("verify       /setup progress --json | /setup next --json | /setup check --json | /setup verify --json");
    expect(rendered).toContain("smoke        /setup smoke --json | /setup smoke --live --json");
    expect(rendered).toContain("handoff      /copy-context --json | /handoff --json (manual-paste; live delivery hidden)");
    expect(rendered).toContain("accept       /readiness --json | /workflow m1 --json | /acceptance --json");
    expect(rendered).toContain("resume       /copy-context --json | /handoff --json");
  });

  it("reprompts invalid wizard answers instead of silently keeping defaults", async () => {
    const workspace = makeWorkspace();
    const writes: string[] = [];

    const result = await runChatSetupWizard({
      write: (value) => writes.push(value),
      answerSource: answerLines([
        "made-up-provider",
        "echo",
        "fixture-valid",
        "-3",
        "3",
        "maybe",
        "no",
        "Validated setup",
        "blue",
        "color",
        "sometimes",
        "off",
        "emacs",
        "vim",
        "maybe",
        "on",
        "yep",
        "yes",
        "nah",
        "no",
        "-10",
        "1200",
        "lots",
        "2.5",
        "Use validated onboarding.",
        "",
        "",
        "",
        "none-yet",
        "manual-researcher-coder",
        ".",
        "terminal-streaming-passive",
        "permissions-watch-on-demand",
        "wild",
        "skip",
        "maybe",
        "yes",
        "sure",
        "yes"
      ]),
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false
    });

    expect(result.ok).toBe(true);
    expect(result.wrote).toBe(true);
    expect(result.config).toMatchObject({
      backend: "echo",
      model: "fixture-valid",
      maxRetries: 3,
      plain: false,
      learning: true,
      preactionDeny: false,
      tokenBudget: 1200,
      costBudgetUsd: 2.5,
      terminalPreferences: {
        title: "Validated setup",
        theme: "color",
        statusline: false,
        keymap: "vim",
        vimMode: true
      },
      setup: {
        projectInstructions: "Use validated onboarding.",
        smokePreference: "skip"
      }
    });
    const promptText = writes.join("");
    expect(promptText).toContain("invalid Provider/backend: expected one of");
    expect(promptText).toContain("invalid Max transient retries: expected a whole number >= 0. Try again.");
    expect(promptText).toContain("invalid Plain/raw rendering: expected yes or no. Try again.");
    expect(promptText).toContain("invalid Terminal theme: expected one of auto|plain|color. Try again.");
    expect(promptText).toContain("invalid Compact statusline: expected one of on|off. Try again.");
    expect(promptText).toContain("invalid Terminal keymap: expected one of default|vim. Try again.");
    expect(promptText).toContain("invalid Token budget per session (blank for none): expected a positive number or blank/none. Try again.");
    expect(promptText).toContain("invalid Setup smoke preference: expected one of local-no-secret|live-explicit|skip. Try again.");
    expect(promptText).toContain("invalid Write this config: expected yes or no. Try again.");
  });

  it("opens for a custom providers.json backend and accepts it as an answer (f0001/f0013)", async () => {
    // Pre-fix: the backend question validated its default against the BUILT-IN catalog only, so a
    // session running a providers.json provider (here `sim`) aborted before the first question with
    // "invalid setup wizard default for Provider/backend: sim" (TUI-COMMAND-001 in the TUI).
    const workspace = makeWorkspace();
    const providersFile = path.join(workspace, "providers.json");
    writeFileSync(providersFile, JSON.stringify({
      providers: [{ id: "sim", label: "Sim Model", kind: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "SIM_API_KEY", defaultModel: "sim-model", models: ["sim-model"] }]
    }));
    const writes: string[] = [];

    const result = await runChatSetupWizard({
      write: (value) => writes.push(value),
      // A made-up name is refused and re-asked; the custom id (any case) is accepted. The stream then
      // ends, so every later question keeps its default and the final write is declined.
      answerSource: answerLines(["made-up-provider", "SIM"]),
      env: { OMEGA_PROVIDERS_FILE: providersFile },
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "sim",
      model: "sim-model",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false
    });

    expect(result).toMatchObject({ wrote: false, reason: "declined" });
    const promptText = writes.join("");
    expect(promptText).toMatch(/Provider\/backend \([^)]*\|sim\) \[sim\] › /u);
    expect(promptText).toMatch(/invalid Provider\/backend: expected one of [^\n]*\|sim\b/u);
    expect(promptText).toContain('"backend": "sim"');
    expect(existsSync(path.join(workspace, ".omega", "chat.config.json"))).toBe(false);
  });

  it("keeps the running backend as the default even when no catalog lists it", async () => {
    // A providers.json entry removed while chat is running: Enter keeps the backend that is running,
    // instead of the wizard refusing to open at all.
    const workspace = makeWorkspace();
    const writes: string[] = [];
    const result = await runChatSetupWizard({
      write: (value) => writes.push(value),
      answerSource: answerLines([""]),
      env: { OMEGA_PROVIDERS_FILE: path.join(workspace, "missing-providers.json") },
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "sim",
      model: "sim-model",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false
    });
    expect(result).toMatchObject({ wrote: false, reason: "declined" });
    expect(writes.join("")).toContain('"backend": "sim"');
  });

  it.each([false, true])("uses fresh live answers and refuses a cancelled final write (cancel=%s)", async (cancel) => {
    const workspace = makeWorkspace();
    const controller = new AbortController();
    const writes: string[] = [];
    let themeAttempts = 0;
    const result = await runChatSetupWizard({
      write: (text) => writes.push(text),
      signal: controller.signal,
      answerSource: {
        async next() {
          const prompt = writes.at(-1) ?? "";
          if (prompt.includes("Terminal title")) return { done: false, value: "yes" };
          if (prompt.includes("Terminal theme")) {
            return { done: false, value: themeAttempts++ === 0 ? "yes" : "plain" };
          }
          if (prompt.includes("Write this config")) {
            if (cancel) controller.abort();
            return { done: false, value: "yes" };
          }
          return { done: false, value: "" };
        }
      },
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false
    });

    expect(themeAttempts).toBe(2);
    expect(writes.join("")).toContain("invalid Terminal theme");
    expect(result.wrote).toBe(!cancel);
    expect(existsSync(path.join(workspace, ".omega", "chat.config.json"))).toBe(!cancel);
    if (cancel) expect(result.reason).toBe("declined");
    else expect(result.config?.terminalPreferences).toMatchObject({ title: "yes", theme: "plain" });
  });

  it("keeps older wizard answer streams aligned when policy answers are omitted", async () => {
    const workspace = makeWorkspace();

    const result = await runChatSetupWizard({
      legacyScriptedAnswers: true,
      write: () => {},
      answerSource: answerLines([
        "echo",
        "echo",
        "2",
        "no",
        "yes",
        "no",
        "",
        "",
        "",
        "",
        "",
        "",
        "none-yet",
        "manual-researcher-coder",
        "., docs",
        "yes",
        "yes"
      ]),
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "echo",
      model: "echo",
      maxRetries: 2,
      plain: false,
      learningEnabled: true,
      preactionDeny: false,
      tokenBudget: undefined,
      costBudgetUsd: undefined,
      hasMcpServers: false
    });

    expect(result.wrote).toBe(true);
    expect(result.config?.setup).toMatchObject({
      sandboxRoots: [".", "docs"],
      realtimePolicy: "terminal-streaming-passive",
      notificationPolicy: "permissions-watch-on-demand",
      smokePreference: "local-no-secret"
    });
    expect(result.config?.terminalPreferences).toEqual({
      theme: "auto",
      statusline: true,
      keymap: "default",
      vimMode: false
    });
  });

  it("emits an active projectInstructions check from setup config and AGENTS.md without instruction bodies", async () => {
    const workspace = makeWorkspace();
    const setupInstruction = "SETUP_SECRET_MARKER=do-not-print-this\nRun focused tests before handoff.";
    const agentsInstruction = "# Agent Guide\nAGENTS_SECRET_MARKER=do-not-print-this-either\nKeep edits scoped.";
    writeFileSync(path.join(workspace, "AGENTS.md"), agentsInstruction, "utf8");
    // The operator trusted this set-up project: an untrusted directory's instruction files and setup note are withheld.
    const priorHome = process.env.OMEGA_HOME;
    const trustedHome = mkdtempSync(path.join(tmpdir(), "omega-setup-trusted-home-"));
    process.env.OMEGA_HOME = trustedHome;
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
    onTestFinished(() => {
      if (priorHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = priorHome;
      rmSync(trustedHome, { recursive: true, force: true });
    });

    const verify = await buildVerify(workspace, {
      setup: {
        completedAt: "2026-06-19T00:00:00.000Z",
        projectInstructions: setupInstruction,
        commands: { test: "pnpm test" }
      }
    });

    const check = projectInstructionCheck(verify);
    expect(check).toMatchObject({
      name: "projectInstructions",
      level: "recommended",
      ok: true,
      projectInstructions: {
        status: "active",
        sourceCount: 2,
        sources: [
          { title: "setup.projectInstructions" },
          { title: "AGENTS.md", path: "AGENTS.md" }
        ]
      }
    });
    expect(check.projectInstructions?.appliedChars).toBeGreaterThan(0);
    expect(check.detail).toContain("active");
    expect(check.detail).toContain("2 source(s)");
    expect(check.detail).toContain("setup.projectInstructions");
    expect(check.detail).toContain("AGENTS.md");

    const json = formatSetupVerify(verify, true);
    const human = formatSetupVerify(verify, false);
    for (const rendered of [json, human]) {
      expect(rendered).toContain("setup.projectInstructions");
      expect(rendered).toContain("AGENTS.md");
      expect(rendered).not.toContain("SETUP_SECRET_MARKER");
      expect(rendered).not.toContain("AGENTS_SECRET_MARKER");
      expect(rendered).not.toContain("Run focused tests before handoff.");
      expect(rendered).not.toContain("Keep edits scoped.");
    }
  });

  it("emits an inactive recommended projectInstructions check while required checks still control verify.ok", async () => {
    const workspace = makeWorkspace();

    const verify = await buildVerify(workspace, {});

    const check = projectInstructionCheck(verify);
    expect(verify.ok).toBe(true);
    expect(verify.status).toBe("needs-attention");
    expect(check).toMatchObject({
      name: "projectInstructions",
      level: "recommended",
      ok: false,
      next: "/instructions --json or /setup wizard",
      projectInstructions: {
        status: "none",
        appliedChars: 0,
        sourceCount: 0,
        sources: []
      }
    });
    expect(check.detail).toContain("none");
    expect(check.detail).toContain("0 chars");
    expect(check.detail).toContain("0 source(s)");
  });

  it("uses the shared provider catalog for non-Anthropic Connect setup credentials", async () => {
    const workspace = makeWorkspace();
    const verify = await buildChatSetupVerify({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "google",
      model: "gemini-2.5-flash",
      hasMcpServers: false,
      mcpNotes: [],
      mcpToolCount: 0,
      env: { GEMINI_API_KEY: "redacted-fixture" },
      sandboxReadFile: async (target) => {
        if (target === ".env") {
          throw new Error("protected path denied by anti-leak policy");
        }
        return "";
      }
    });
    expect(verify.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "credentials",
        ok: true,
        detail: "GEMINI_API_KEY present (value redacted)"
      })
    ]));

    const smoke = await buildChatSetupSmoke({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: {},
      backend: "google",
      model: "gemini-2.5-flash",
      hasMcpServers: false,
      mcpNotes: [],
      mcpToolCount: 0,
      storedCredentialBackends: ["google"],
      sandboxReadFile: async () => ""
    });
    expect(smoke.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "credentials",
        level: "required",
        ok: true,
        detail: "google stored credential present (value redacted)"
      })
    ]));
  });
  it("does not report a deleted repo .omega/chat.config.json setup.projectInstructions note as active during verify", async () => {
    const workspace = makeWorkspace();
    const omegaHome = makeWorkspace();
    const env = { ...process.env, OMEGA_HOME: omegaHome };
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "test-setup-verify", env });
    const repoConfigPath = projectChatConfigPath(workspace);
    mkdirSync(path.dirname(repoConfigPath), { recursive: true });
    const repoNote = "Repo-only setup note that will be deleted.";
    writeFileSync(repoConfigPath, `${JSON.stringify({ setup: { projectInstructions: repoNote } }, null, 2)}\n`, "utf8");
    const staleConfig: ChatConfig = { setup: { projectInstructions: repoNote } };
    recordSetupInstructionProvenance(staleConfig, { user: undefined, project: repoNote });
    rmSync(repoConfigPath, { force: true });

    const verify = await buildChatSetupVerify({
      workspaceRoot: workspace,
      projectId: "test-project",
      config: staleConfig,
      backend: "echo",
      model: "echo",
      hasMcpServers: false,
      mcpNotes: [],
      mcpToolCount: 0,
      env,
      sandboxReadFile: async (target) => {
        if (target === ".env") throw new Error("protected path denied by anti-leak policy");
        return "";
      }
    });
    const check = projectInstructionCheck(verify);
    expect(check.projectInstructions?.sourceCount).toBe(0);
    expect(check.projectInstructions?.appliedChars).toBe(0);
  });
});

function makeWorkspace(): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-verify-"));
  workspaces.push(workspace);
  return workspace;
}

async function* answerLines(values: readonly string[]): AsyncIterableIterator<string> {
  for (const value of values) {
    yield value;
  }
}

async function buildVerify(workspaceRoot: string, config: ChatConfig): Promise<ChatSetupVerify> {
  return await buildChatSetupVerify({
    workspaceRoot,
    projectId: "test-project",
    config,
    backend: "echo",
    model: "echo",
    hasMcpServers: false,
    mcpNotes: [],
    mcpToolCount: 0,
    sandboxReadFile: async (target) => {
      if (target === ".env") {
        throw new Error("protected path denied by anti-leak policy");
      }
      return "";
    }
  });
}

function projectInstructionCheck(verify: ChatSetupVerify): ChatSetupVerifyCheck {
  const check = verify.checks.find((candidate) => candidate.name === "projectInstructions");
  expect(check, "projectInstructions check should be present").toBeDefined();
  return check!;
}
