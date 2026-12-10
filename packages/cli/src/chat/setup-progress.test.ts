import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatConfig } from "./config.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  buildChatSetupProgress,
  formatSetupProgress
} from "./setup-progress.js";
import { CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE } from "./setup-wizard.js";

const workspaces: string[] = [];
const EXPECTED_SETUP_SCRIPT_SEQUENCE = [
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
const EXPECTED_FIRST_RUN_PATH_SEQUENCE = [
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
const EXPECTED_SETUP_READY_NEXT_COMMANDS = [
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

describe("chat setup progress", () => {
  afterEach(() => {
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("shows first-run setup gates left without writing, networking, reading secrets, or starting a model turn", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const workspace = makeWorkspace();
    const progress = await setupProgress(workspace, {}, {
      backend: "echo",
      model: "echo",
      hasMcpServers: false,
      mcpToolCount: 0
    });

    expect(progress).toMatchObject({
      protocol: "omega-chat-setup-progress/v0",
      ok: false,
      modelTurn: false,
      safety: {
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      },
      required: {
        done: 1,
        total: 4,
        remaining: 3,
        percent: 25
      },
      blockers: ["project-config", "verification", "smoke"],
      actionPlan: {
        status: "needs-action",
        sourceCommand: "/setup progress --json",
        answerFile: ".omega/setup.answers.json",
        nextCommand: "/setup bootstrap --write --yes --json",
        commands: expect.arrayContaining([
          expect.objectContaining({
            id: "setup:write-bootstrap",
            command: "/setup bootstrap --write --yes --json",
            effect: "prepare",
            writes: true,
            requiresConfirmation: true
          }),
          expect.objectContaining({
            id: "setup:inspect-bootstrap",
            command: "/setup bootstrap --json",
            effect: "inspect",
            writes: false,
            requiresConfirmation: false
          }),
          expect.objectContaining({
            id: "setup:dry-run-answer-file",
            command: "/setup plan --answers .omega/setup.answers.json --json",
            effect: "dry-run",
            writes: false,
            requiresConfirmation: false
          }),
          expect.objectContaining({
            id: "setup:apply-answer-file",
            command: "/setup apply --answers .omega/setup.answers.json --yes --json",
            effect: "apply",
            writes: true,
            requiresConfirmation: true
          }),
          expect.objectContaining({
            id: "setup:interactive-wizard",
            command: "/setup wizard",
            effect: "interactive-write",
            writes: true,
            requiresConfirmation: true
          }),
          expect.objectContaining({
            id: "setup:check",
            command: "/setup check --json",
            effect: "verify",
            writes: false,
            requiresConfirmation: false
          })
        ])
      },
      guidedPath: expect.objectContaining({
        protocol: "omega-chat-setup-progress-guided-path/v0",
        mode: "terminal-first-run",
        status: "blocked",
        nextCommand: "/setup bootstrap --write --yes --json",
        copyableNextCommand: "/setup bootstrap --write --yes --json",
        blocked: ["project-config", "verification", "smoke"],
        done: ["provider"],
        nextStep: expect.objectContaining({
          id: "project-config",
          state: "blocked",
          current: true,
          command: "/setup bootstrap --write --yes --json",
          copyableCommand: "/setup bootstrap --write --yes --json",
          boundary: "confirmed-local-write"
        }),
        releaseBoundary: expect.objectContaining({
          protocol: "omega-chat-setup-delivery-boundary/v0",
          defaultMessagingDelivery: "manual-paste",
          manualHandoffCommand: "/copy-context --json",
          liveMessagingDelivery: "external-setup-required",
          backendRequiredDelivery: "receipt-only-hidden",
          hiddenBackendCommands: ["omega setup", "/login --json", "/setup smoke --live --json"]
        }),
        safety: expect.objectContaining({
          deterministic: true,
          receiptOnly: true,
          commandsNotExecuted: true,
          manualExternalSetupRequired: true,
          backendRequiredWork: "receipt-only-hidden"
        })
      }),
      firstRunSummary: expect.objectContaining({
        protocol: "omega-chat-setup-first-run-summary/v0",
        mode: "terminal-first-run",
        status: "needs-project-config",
        exactNext: "/setup bootstrap --write --yes --json",
        path: expect.objectContaining({
          protocol: "omega-chat-setup-first-run-path/v0",
          phaseOrder: ["setup", "check", "verify", "smoke", "connect", "release"],
          nextCommand: "/setup bootstrap --write --yes --json",
          exactSequence: EXPECTED_FIRST_RUN_PATH_SEQUENCE,
          currentStep: expect.objectContaining({
            phase: "setup",
            command: "/setup bootstrap --write --yes --json",
            sequencePosition: 2,
            writes: true,
            requiresConfirmation: true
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
        commands: expect.objectContaining({
          now: "/now --json",
          login: "/login --json",
          setupNext: "/setup next --json",
          smoke: "/setup smoke --json",
          connect: "/copy-context --json",
          terminalSetup: "/terminal-setup --json",
          home: "/home"
        }),
        order: ["/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"],
        next: ["/setup bootstrap --write --yes --json", "/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"],
        safety: expect.objectContaining({
          deterministic: true,
          receiptOnly: true,
          runsCommands: false,
          modelTurn: false
        })
      }),
      commandSequence: EXPECTED_SETUP_SCRIPT_SEQUENCE,
      firstRunPath: expect.objectContaining({
        exactSequence: EXPECTED_FIRST_RUN_PATH_SEQUENCE,
        nextCommand: "/setup bootstrap --write --yes --json"
      }),
      commandReference: expect.objectContaining({
        protocol: "omega-chat-setup-command-reference/v0",
        aliases: ["/onboarding", "/onboard"],
        nextEntrypoints: ["/setup next --json", "/onboarding --json", "/onboard --json"],
        modeOrder: ["status", "next", "check", "bootstrap", "questions", "plan", "apply", "progress", "smoke", "verify", "wizard"],
        scriptSequence: EXPECTED_SETUP_SCRIPT_SEQUENCE,
        releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE
      }),
      receipts: {
        next: expect.objectContaining({
          commandReference: expect.objectContaining({
            scriptSequence: expect.arrayContaining(["/acceptance --json", "/release --json"])
          })
        }),
        verify: expect.any(Object),
        smoke: expect.any(Object)
      }
    });
    expect(progress.stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "project-config", required: true, status: "needs-action", command: "/setup bootstrap --write --yes --json" }),
      expect.objectContaining({ id: "provider", required: true, status: "done", command: "/models --json" }),
      expect.objectContaining({
        id: "verification",
        required: true,
        status: "needs-action",
        command: "/setup verify --json",
        detail: "blocked until project chat config is written; apply the reviewed answer file or run the guided wizard first"
      }),
      expect.objectContaining({
        id: "smoke",
        required: true,
        status: "needs-action",
        command: "/setup smoke --json",
        detail: "blocked until project chat config and verification are complete; smoke runs after setup check and verify"
      }),
      expect.objectContaining({ id: "tools-team", required: false, status: "optional", command: "/capabilities --json" })
    ]));
    expect(progress.next).toEqual([
      "/setup bootstrap --write --yes --json",
      "/setup bootstrap --json",
      "/setup questions --json",
      "/setup plan --answers .omega/setup.answers.json --json",
      "/setup apply --answers .omega/setup.answers.json --yes --json",
      "/setup wizard"
    ]);

    const json = JSON.parse(formatSetupProgress(progress, true)) as {
      setupProgress: {
        protocol: string;
        required: { percent: number };
        guidedPath: { copyableNextCommand: string; nextStep: { id: string } };
        setupHealth: {
          protocol: string;
          status: string;
          nextCommand: string;
          copyableNextCommand: string;
          currentStep: { id: string; boundary: string };
          required: { percent: number };
        };
        firstRunPathSummary: {
          protocol: string;
          status: string;
          nextCommand: string;
          copyableNextCommand: string;
          steps: Array<{ order: number; id: string; state: string; command: string; boundary: string }>;
          orderedCommands: string[];
        };
        firstRunPath: { nextCommand: string; exactSequence: string[] };
        releaseV1PriorityOrder: { protocol: string; policy: string; stages: Array<{ order: number; id: string; label: string; ownerCommand: string }> };
        backendBoundaryPolicy: {
          protocol: string;
          disposition: string;
          defaultMessagingDelivery: string;
          liveMessagingDelivery: string;
          backendRequiredDelivery: string;
          manualHandoffCommand: string;
          hiddenBackendCommands: string[];
          messagingPolicy: string;
          providerPolicy: string;
          safety: { noCloudImplementation: boolean; noBackendProvisioning: boolean; receiptOnly: boolean };
        };
      };
    };
    expect(json.setupProgress.protocol).toBe("omega-chat-setup-progress/v0");
    expect(json.setupProgress.required.percent).toBe(25);
    expect(json.setupProgress.guidedPath.copyableNextCommand).toBe("/setup bootstrap --write --yes --json");
    expect(json.setupProgress.guidedPath.nextStep.id).toBe("project-config");
    expect(json.setupProgress.setupHealth).toMatchObject({
      protocol: "omega-chat-setup-progress-health/v0",
      status: "blocked",
      nextCommand: "/setup bootstrap --write --yes --json",
      copyableNextCommand: "/setup bootstrap --write --yes --json",
      currentStep: { id: "project-config", boundary: "confirmed-local-write" },
      required: { percent: 25 }
    });
    expect(json.setupProgress.firstRunPathSummary).toMatchObject({
      protocol: "omega-chat-setup-progress-first-run-path-summary/v0",
      status: "blocked",
      nextCommand: "/setup bootstrap --write --yes --json",
      copyableNextCommand: "/setup bootstrap --write --yes --json"
    });
    expect(json.setupProgress.firstRunPathSummary.steps.slice(0, 3)).toEqual([
      expect.objectContaining({ order: 1, id: "project-config", state: "blocked", command: "/setup bootstrap --write --yes --json", boundary: "confirmed-local-write" }),
      expect.objectContaining({ order: 2, id: "provider", state: "done", command: "/models --json", boundary: "local-receipt" }),
      expect.objectContaining({ order: 3, id: "verification", state: "blocked", command: "/setup verify --json", boundary: "local-receipt" })
    ]);
    expect(json.setupProgress.firstRunPathSummary.orderedCommands).toContain("/copy-context --json");
    expect(json.setupProgress.firstRunPath.nextCommand).toBe("/setup bootstrap --write --yes --json");
    expect(json.setupProgress.firstRunPath.exactSequence).toEqual(EXPECTED_FIRST_RUN_PATH_SEQUENCE);
    expect(json.setupProgress.releaseV1PriorityOrder).toMatchObject({
      protocol: "omega-chat-release-priority/v0",
      policy: "pm-ordered-release-slices",
      stages: [
        expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
        expect.objectContaining({ order: 2, id: "required-components", ownerCommand: "/components --json" }),
        expect.objectContaining({ order: 3, id: "chat-ux", ownerCommand: "/activity --json" }),
        expect.objectContaining({ order: 4, id: "slash-commands", ownerCommand: "/commands --json" }),
        expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
      ]
    });
    expect(json.setupProgress.backendBoundaryPolicy).toMatchObject({
      protocol: "omega-chat-setup-progress-backend-boundary/v0",
      disposition: "manual-external-or-explicit-provider-setup",
      defaultMessagingDelivery: "manual-paste",
      liveMessagingDelivery: "external-setup-required",
      backendRequiredDelivery: "receipt-only-hidden",
      manualHandoffCommand: "/copy-context --json",
      messagingPolicy: "manual-paste-receipt-only",
      providerPolicy: "explicit-provider-setup-only",
      safety: {
        noCloudImplementation: true,
        noBackendProvisioning: true,
        receiptOnly: true
      }
    });
    expect(json.setupProgress.backendBoundaryPolicy.hiddenBackendCommands).toEqual(["omega setup", "/login --json", "/setup smoke --live --json"]);
    const human = formatSetupProgress(progress, false);
    expect(human).toContain("setup progress:");
    expect(human).toContain("status         blocked");
    expect(human).toContain("next action    Project chat config -> /setup bootstrap --write --yes --json");
    expect(human).toContain("first-run      next Project chat config /setup bootstrap --write --yes --json -> done Model provider /models --json");
    expect(human).toContain("ordered path:");
    expect(human).toContain("priority       1. First-run setup -> 2. Live status -> 3. Component audit -> 4. Manual handoff -> 5. Release readiness -> 6. Actions");
    expect(human).toContain("required       1/4 (25%)");
    expect(human).toContain("next step      project-config -> /setup bootstrap --write --yes --json");
    expect(human).toContain("copy command   /setup bootstrap --write --yes --json");
    expect(human).toContain("blockers       project-config, verification, smoke");
    expect(human).toContain("summary        3 setup gates left before M-1 acceptance.");
    expect(human).toContain("backend policy manual-external-or-explicit-provider-setup; messaging=manual-paste-receipt-only; provider=explicit-provider-setup-only");
    expect(human).toContain("boundary       handoff /copy-context --json (manual-paste; live=external-setup-required); backend receipt-only-hidden");
    expect(human).toContain("hidden backend 3 commands; visible only in --json backendBoundaryPolicy");
    expect(human).not.toContain("hidden backend omega setup");
    expect(human).toContain("path           project-config:next -> provider:done -> verification:blocked -> smoke:blocked -> tools-team:optional -> manual-handoff:pending -> readiness:pending -> release:pending");
    expect(human).toContain("path detail:");
    expect(human).toContain("01. next     project-config /setup bootstrap --write --yes --json [confirmed-local-write]");
    expect(human).toContain("02. done     provider");
    expect(human).toContain("03. blocked  verification");
    expect(human).toContain("04. blocked  smoke");
    expect(human).toContain("06. pending  manual-handoff /copy-context --json [manual-handoff]");
    expect(human).toContain("action plan:");
    expect(human).toContain("next              /setup bootstrap --write --yes --json");
    expect(human).toContain("prepare           /setup bootstrap --write --yes --json (writes, confirm)");
    expect(human).toContain("apply             /setup apply --answers .omega/setup.answers.json --yes --json (writes, confirm)");
    expect(human).toContain("inspect           /setup bootstrap --json (no-write, no-confirm)");
    expect(human).toContain("/setup plan --answers .omega/setup.answers.json --json");
    expect(human).toContain("/setup apply --answers .omega/setup.answers.json --yes --json");
    expect(human).not.toContain("omega setup --answers .omega/setup.answers.json --apply --check --smoke --yes --json");
    expect(human).toContain("release sequence:");
    expect(human).toContain("/setup next --json -> /setup bootstrap --write --yes --json -> /setup plan --answers .omega/setup.answers.json --json");
    expect(human).toContain("/setup apply --answers .omega/setup.answers.json --yes --json -> /setup check --json");
    expect(human).toContain("/acceptance --json -> /release --json");
    expect(human).toContain("next:");
    expect(human).toContain("      - /setup bootstrap --write --yes --json");
    expect(human).toContain("/setup smoke --json -> /copy-context --json -> /readiness --json");
    expect(human).toContain("/acceptance --json -> /release --json");
    expect(progress.commandSequence.indexOf("/setup apply --answers .omega/setup.answers.json --yes --json")).toBeLessThan(
      progress.commandSequence.indexOf("/setup check --json")
    );
    expect(progress.commandSequence.indexOf("/setup check --json")).toBeLessThan(
      progress.commandSequence.indexOf("/setup verify --json")
    );
  });

  it("reports local no-secret echo setup complete once project config is written", async () => {
    const workspace = makeWorkspace();
    trustWorkspace(workspace);
    const config: ChatConfig = {
      backend: "echo",
      model: "fixture-capture",
      setup: {
        completedAt: "2026-06-19T00:00:00.000Z",
        projectId: "test-project",
        projectInstructions: "Run focused verification before handoff.",
        commands: { test: "pnpm test" },
        mcpPolicy: "configured",
        subagentPolicy: "manual-researcher-coder",
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret",
        sandboxRoots: [workspace],
        verification: ["config-parse", "chat-config-load", "sandbox-policy-present"]
      }
    };

    const progress = await setupProgress(workspace, config, {
      backend: "echo",
      model: "fixture-capture",
      hasMcpServers: true,
      mcpToolCount: 1
    });

    expect(progress.ok).toBe(true);
    expect(progress.required).toEqual({
      done: 4,
      total: 4,
      remaining: 0,
      percent: 100
    });
    expect(progress.blockers).toEqual([]);
    expect(progress.stages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "provider",
        required: true,
        status: "done",
        command: "/models --json",
        detail: "echo / fixture-capture; local no-secret provider ready"
      })
    ]));
    expect(progress.next).toEqual([
      ...EXPECTED_SETUP_READY_NEXT_COMMANDS
    ]);
    expect(progress.firstRunSummary).toMatchObject({
      protocol: "omega-chat-setup-first-run-summary/v0",
      status: "ready-to-verify",
      exactNext: "/copy-context --json",
      next: ["/copy-context --json", "/now --json", "/setup next --json", "/setup smoke --json", "/terminal-setup --json", "/home"]
    });
    expect(progress.guidedPath).toMatchObject({
      status: "ready",
      nextCommand: "/copy-context --json",
      copyableNextCommand: "/copy-context --json",
      blocked: [],
      nextStep: expect.objectContaining({
        id: "manual-handoff",
        current: true,
        command: "/copy-context --json",
        copyableCommand: "/copy-context --json",
        boundary: "manual-handoff"
      })
    });
    expect(progress.actionPlan).toMatchObject({
      status: "ready",
      nextCommand: "/copy-context --json",
      commands: [
        expect.objectContaining({ id: "setup:manual-handoff", command: "/copy-context --json", effect: "handoff" }),
        expect.objectContaining({ id: "setup:readiness", command: "/readiness --json", effect: "accept" }),
        expect.objectContaining({ id: "setup:workflow", command: "/workflow m1 --json", effect: "accept" }),
        expect.objectContaining({ id: "setup:acceptance", command: "/acceptance --json", effect: "accept" }),
        expect.objectContaining({ id: "setup:release", command: "/release --json", effect: "release" }),
        expect.objectContaining({ id: "setup:release-run", command: "/release run --json", effect: "release" }),
        expect.objectContaining({ id: "setup:release-evidence", command: "/release evidence --json", effect: "release" }),
        expect.objectContaining({ id: "setup:release-package", command: "/release package --json", effect: "release" }),
        expect.objectContaining({ id: "setup:release-package-proof", command: "/release package-proof --json", effect: "release" }),
        expect.objectContaining({ id: "setup:release-package-evidence", command: "/release package-evidence --json", effect: "release" }),
        expect.objectContaining({ id: "setup:handoff", command: "/handoff --json", effect: "handoff" }),
        expect.objectContaining({ id: "setup:sessions", command: "/sessions --json", effect: "handoff" }),
        expect.objectContaining({ id: "setup:channels", command: "/channels --json", effect: "handoff" }),
        expect.objectContaining({ id: "setup:notifications", command: "/notifications --json", effect: "handoff" })
      ]
    });
  });

  it("reports completion when project config, provider, verification, and smoke required gates pass", async () => {
    const workspace = makeWorkspace();
    const trustedHome = trustWorkspace(workspace);
    const config: ChatConfig = {
      backend: "openai",
      model: "gpt-4.1",
      setup: {
        completedAt: "2026-06-19T00:00:00.000Z",
        projectId: "test-project",
        projectInstructions: "Run focused verification before handoff.",
        commands: { test: "pnpm test" },
        mcpPolicy: "configured",
        subagentPolicy: "manual-researcher-coder",
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret",
        sandboxRoots: [workspace],
        verification: ["config-parse", "chat-config-load", "sandbox-policy-present"]
      }
    };

    const progress = await setupProgress(workspace, config, {
      backend: "openai",
      model: "gpt-4.1",
      hasMcpServers: true,
      mcpToolCount: 2,
      env: { OPENAI_API_KEY: "redacted-fixture", OMEGA_HOME: trustedHome }
    });

    expect(progress.ok).toBe(true);
    expect(progress.required).toEqual({
      done: 4,
      total: 4,
      remaining: 0,
      percent: 100
    });
    expect(progress.blockers).toEqual([]);
    expect(progress.next).toEqual([
      ...EXPECTED_SETUP_READY_NEXT_COMMANDS
    ]);
    expect(progress.summary).toBe("Setup required gates are complete; package the manual messaging handoff, then run M-1 readiness and release receipts.");
    expect(formatSetupProgress(progress, false)).toContain("blockers       none");
  });

  it("an undecided directory withholds its project instructions and points the ready next steps at /instructions", async () => {
    const workspace = makeWorkspace();
    makeOmegaHome();
    const config: ChatConfig = {
      backend: "echo",
      model: "fixture-capture",
      setup: {
        completedAt: "2026-06-19T00:00:00.000Z",
        projectId: "test-project",
        projectInstructions: "Run focused verification before handoff.",
        commands: { test: "pnpm test" },
        mcpPolicy: "configured",
        subagentPolicy: "manual-researcher-coder",
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret",
        sandboxRoots: [workspace],
        verification: ["config-parse", "chat-config-load", "sandbox-policy-present"]
      }
    };

    const progress = await setupProgress(workspace, config, {
      backend: "echo",
      model: "fixture-capture",
      hasMcpServers: true,
      mcpToolCount: 1
    });

    expect(progress.ok).toBe(true);
    expect(progress.blockers).toEqual([]);
    expect(progress.next).toEqual([
      ...EXPECTED_SETUP_READY_NEXT_COMMANDS,
      "/instructions --json or /setup wizard"
    ]);
    expect(progress.receipts.verify.status).toBe("needs-attention");
    expect(progress.receipts.verify.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "projectInstructions",
        level: "recommended",
        ok: false,
        detail: "none · 0 chars · 1 source(s) · sources: setup.projectInstructions (.omega/chat.config.json)",
        next: "/instructions --json or /setup wizard"
      })
    ]));
    const human = formatSetupProgress(progress, false);
    expect(human).toContain("recommended   /instructions --json or /setup wizard");
    expect(human).toContain("inspect           /instructions --json or /setup wizard (no-write, no-confirm)");
  });

  it("counts a stored Connect credential as passing the progress smoke gate without an env var", async () => {
    const workspace = makeWorkspace();
    const config: ChatConfig = {
      backend: "openai",
      model: "gpt-4.1",
      setup: {
        completedAt: "2026-06-19T00:00:00.000Z",
        projectId: "test-project",
        projectInstructions: "Run focused verification before handoff.",
        commands: { test: "pnpm test" },
        mcpPolicy: "configured",
        subagentPolicy: "manual-researcher-coder",
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret",
        sandboxRoots: [workspace],
        verification: ["config-parse", "chat-config-load", "sandbox-policy-present"]
      }
    };

    const progress = await setupProgress(workspace, config, {
      backend: "openai",
      model: "gpt-4.1",
      hasMcpServers: true,
      mcpToolCount: 2,
      storedCredentialBackends: ["openai"]
    });

    expect(progress.ok).toBe(true);
    expect(progress.required).toEqual({
      done: 4,
      total: 4,
      remaining: 0,
      percent: 100
    });
    expect(progress.blockers).toEqual([]);
    expect(progress.stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "smoke", required: true, status: "done", command: "/setup smoke --json" })
    ]));
    expect(progress.receipts.smoke.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "credentials",
        level: "required",
        ok: true,
        detail: "openai stored credential present (value redacted)"
      })
    ]));
  });
});

/**
 * The operator trusted this workspace: an undecided directory runs reduced and withholds its project instructions.
 * Points OMEGA_HOME at a fresh home holding the trusted decision and returns that home.
 */
function trustWorkspace(workspace: string): string {
  const home = makeOmegaHome();
  recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: home } });
  return home;
}

/** A fresh Omega home with no trust decision, set as OMEGA_HOME for this test. */
function makeOmegaHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "omega-setup-progress-home-"));
  workspaces.push(home);
  vi.stubEnv("OMEGA_HOME", home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  return home;
}

function makeWorkspace(): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-progress-"));
  workspaces.push(workspace);
  return workspace;
}

async function setupProgress(
  workspaceRoot: string,
  config: ChatConfig,
  options: {
    readonly backend: string;
    readonly model: string;
    readonly hasMcpServers: boolean;
    readonly mcpToolCount: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly storedCredentialBackends?: readonly string[];
  }
) {
  return await buildChatSetupProgress({
    next: {
      workspaceRoot,
      projectId: "test-project",
      config,
      backend: options.backend,
      model: options.model,
      hasMcpServers: options.hasMcpServers,
      learningEnabled: true,
      preactionDeny: false,
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.storedCredentialBackends !== undefined ? { storedCredentialBackends: options.storedCredentialBackends } : {})
    },
    verify: {
      workspaceRoot,
      projectId: "test-project",
      config,
      backend: options.backend,
      model: options.model,
      hasMcpServers: options.hasMcpServers,
      mcpNotes: [],
      mcpToolCount: options.mcpToolCount,
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.storedCredentialBackends !== undefined ? { storedCredentialBackends: options.storedCredentialBackends } : {}),
      sandboxReadFile: antiLeakReadFile
    },
    smoke: {
      workspaceRoot,
      projectId: "test-project",
      config,
      backend: options.backend,
      model: options.model,
      hasMcpServers: options.hasMcpServers,
      mcpNotes: [],
      mcpToolCount: options.mcpToolCount,
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.storedCredentialBackends !== undefined ? { storedCredentialBackends: options.storedCredentialBackends } : {}),
      sandboxReadFile: antiLeakReadFile
    }
  });
}

async function antiLeakReadFile(target: string): Promise<string> {
  if (target === ".env") {
    throw new Error("protected path denied by anti-leak policy");
  }
  return "";
}
