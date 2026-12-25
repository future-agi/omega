import { mkdtempSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { addConnector } from "./connectors.js";
import {
  buildChatConnectionGuideReceipt,
  createConnectionSlashCommand
} from "./connection-surface.js";
import {
  CHAT_MANUAL_HANDOFF_COMMANDS,
  CHAT_MESSAGING_HANDOFF_VERIFY_COMMANDS
} from "./handoff-command-paths.js";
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

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "connection and messaging work",
      signalCount: 3,
      signals: ["connect", "messaging", "notifications"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-connect",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /connect --json before claiming external messaging integration."]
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

describe("connection surface", () => {
  it("emits a native no-turn messaging connection status receipt", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createConnectionSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/connect messaging --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      connect: {
        protocol: string;
        command: string;
        aliases: string[];
        invokedAs: string;
        status: string;
        target: { raw: string; normalized: string; inferredKind: string };
        statusCard: {
          title: string;
          state: string;
          connectionState: string;
          checksRun: boolean;
          selected: string | null;
          summary: string;
          receiptOnly: boolean;
          checks: Array<{
            id: string;
            status: string;
            connectionState: string;
            setupStatus: string;
            checkCommand: string;
            nextCommand: string;
            executesInReceipt: boolean;
          }>;
        };
        setup: {
          target: string;
          status: string;
          connectionState: string;
          detail: string;
          nextCommands: string[];
          receiptOnly: boolean;
        };
        messagingHandoff: {
          protocol: string;
          status: string;
          delivery: string;
          liveDelivery: string;
          primaryCommand: string;
          handoffCommand: string;
          verifyCommands: string[];
          localNextCommands: string[];
          path: string[];
          externalSteps: string[];
          fallback: { clipboardUnavailable: string; command: string };
          liveDeliveryBoundary: {
            defaultDelivery: string;
            liveDeliverySetup: string;
            providerSpecificSetup: string;
            backendIntegration: string;
            backendDelivery: string;
            cloudDelivery: string;
            visibleProviderSetupCommands: boolean;
          };
          backendBoundaryAudit: {
            protocol: string;
            status: string;
            hiddenByDefault: boolean;
            defaultDelivery: string;
            liveDelivery: string;
            backendRequiredDelivery: string;
            safeLocalAlternatives: string[];
            explicitReceiptCommands: string[];
            hiddenHumanCommands: string[];
            blockedEffects: Record<string, boolean>;
            features: Array<{ id: string; defaultVisibility: string; releaseDisposition: string; visibleInDefaultHumanOutput: boolean; requiresExplicitCommand: boolean }>;
            safety: Record<string, boolean>;
          };
          safety: {
            receiptOnly: boolean;
            commandsNotExecuted: boolean;
            startsOAuth: boolean;
            opensBrowser: boolean;
            liveNetwork: boolean;
            modelTurn: boolean;
          };
        };
        routes: Array<{ id: string; commands: string[]; hiddenLegacyCommands: string[]; executesInReceipt: boolean }>;
        nextBestAction: {
          target: string;
          label: string;
          connectionState: string;
          command: string;
          reason: string;
          setupStatus: string;
          executesInReceipt: boolean;
        };
        next: string[];
        safety: {
          receiptOnly: boolean;
          commandOnly: boolean;
          noOAuth: boolean;
          noBrowser: boolean;
          noShell: boolean;
          noSecrets: boolean;
          noNetwork: boolean;
          noModel: boolean;
          runsCommands: boolean;
          startsOAuth: boolean;
          runsShell: boolean;
          writes: boolean;
          startsServer: boolean;
          opensBrowser: boolean;
          readsSecrets: boolean;
          liveNetwork: boolean;
          modelTurn: boolean;
        };
      };
    };

    expect(parsed.connect).toEqual(expect.objectContaining({
      protocol: "omega-chat-connection-guide/v0",
      command: "/connect",
      aliases: ["/connections", "/messaging"],
      invokedAs: "/connect",
      status: "receipt-only",
      target: {
        raw: "messaging",
        normalized: "messaging",
        inferredKind: "messaging"
      }
    }));
      expect(parsed.connect.statusCard).toEqual(expect.objectContaining({
        title: "Connection status",
        state: "local-snapshot",
        connectionState: "disconnected",
        checksRun: false,
        selected: "messaging",
        receiptOnly: true
      }));
    expect(parsed.connect.statusCard.checks.map((check) => ({
      id: check.id,
      status: check.status,
      connectionState: check.connectionState,
      setupStatus: check.setupStatus,
      checkCommand: check.checkCommand,
      nextCommand: check.nextCommand,
      executesInReceipt: check.executesInReceipt
    }))).toEqual([
      {
        id: "setup",
        status: "available",
        connectionState: "connected",
        setupStatus: "ready",
        checkCommand: "/setup verify --json",
        nextCommand: "/setup verify --json",
        executesInReceipt: false
      },
      {
        id: "apps",
        status: "available",
        connectionState: "next-action",
        setupStatus: "external-approval",
        checkCommand: "/apps --json",
        nextCommand: "/apps --json",
        executesInReceipt: false
      },
      {
        id: "messaging",
        status: "selected",
        connectionState: "disconnected",
        setupStatus: "setup-required",
        checkCommand: "/channels --json",
        nextCommand: "/copy-context --json",
        executesInReceipt: false
      },
      {
        id: "notifications",
        status: "available",
        connectionState: "next-action",
        setupStatus: "setup-required",
        checkCommand: "/realtime notifications --once --json",
        nextCommand: "/realtime notifications --once --json",
        executesInReceipt: false
      },
      {
        id: "remote",
        status: "available",
        connectionState: "disconnected",
        setupStatus: "setup-required",
        checkCommand: "/remote-control --json",
        nextCommand: "/remote-control --json",
        executesInReceipt: false
      }
    ]);
    expect(parsed.connect.setup).toEqual({
      target: "messaging",
      status: "setup-required",
      connectionState: "disconnected",
      detail: "live messaging delivery is not enabled by this receipt; manual handoff is available; copy context, handoff receipt, channel status, notification posture, and connect guide",
      nextCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
      receiptOnly: true
    });
    expect(parsed.connect.messagingHandoff).toMatchObject({
      protocol: "omega-chat-messaging-handoff-path/v0",
      status: "ready-local-handoff",
      delivery: "manual-paste",
      liveDelivery: "external-setup-required",
      primaryCommand: "/copy-context --json",
      handoffCommand: "/handoff --json",
      verifyCommands: CHAT_MESSAGING_HANDOFF_VERIFY_COMMANDS,
      localNextCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
      path: CHAT_MANUAL_HANDOFF_COMMANDS,
      externalSteps: [
        "paste the copied context or fallback text into the external conversation manually",
        "complete provider setup outside chat only when live delivery is required"
      ],
      fallback: {
        clipboardUnavailable: "use-fallback-text",
        command: "/copy-context --json"
      },
      liveDeliveryBoundary: {
        defaultDelivery: "manual-paste-only",
        liveDeliverySetup: "external-only",
        providerSpecificSetup: "hidden-from-default-human-output",
        backendIntegration: "receipt-only",
        backendDelivery: "unavailable-in-chat",
        cloudDelivery: "hidden-from-default-human-output",
        visibleProviderSetupCommands: false
      },
      backendBoundaryAudit: {
        protocol: "omega-chat-hidden-backend-boundary-audit/v0",
        status: "release-safe",
        hiddenByDefault: true,
        defaultDelivery: "manual-paste",
        liveDelivery: "external-setup-required",
        backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup",
        safeLocalAlternatives: expect.arrayContaining(["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json", "/connect --json"]),
        explicitReceiptCommands: expect.arrayContaining(["/connect --json", "/channels --json", "/notifications --json", "/realtime --json", "/realtime notifications --once --json"]),
        hiddenHumanCommands: ["/cloud", "/advisor", "/messaging-setup", "/remote-env"],
        blockedEffects: expect.objectContaining({
          startsOAuth: false,
          opensBrowser: false,
          startsServer: false,
          cloudProvisioning: false,
          backendDelivery: false,
          liveNetworkByDefault: false,
          readsSecrets: false,
          writesWorkspace: false,
          modelTurn: false
        }),
        features: expect.arrayContaining([
          expect.objectContaining({ id: "live-messaging-delivery", releaseDisposition: "manual-handoff", visibleInDefaultHumanOutput: false, requiresExplicitCommand: true }),
          expect.objectContaining({ id: "cloud-routing", releaseDisposition: "hidden-until-explicit-receipt", visibleInDefaultHumanOutput: false, requiresExplicitCommand: true }),
          expect.objectContaining({ id: "browser-auth", releaseDisposition: "hidden-until-explicit-receipt", visibleInDefaultHumanOutput: false, requiresExplicitCommand: true }),
          expect.objectContaining({ id: "realtime-live-probe", releaseDisposition: "explicit-live-only", visibleInDefaultHumanOutput: false, requiresExplicitCommand: true })
        ]),
        safety: expect.objectContaining({
          deterministic: true,
          receiptOnly: true,
          commandsNotExecuted: true,
          noCloudImplementation: true,
          noBackendProvisioning: true,
          noImplicitLiveNetwork: true
        })
      },
      backendRequiredFeatures: [
        {
          id: "live-messaging-delivery",
          status: "unavailable-in-chat",
          detail: "manual paste is the default; live backend delivery is unavailable from this chat receipt",
          receiptOnly: true,
          visibleProviderSetupCommands: false
        },
        {
          id: "cloud-routing",
          status: "hidden-from-default-output",
          detail: "cloud-hosted routing is not started or configured by /connect",
          receiptOnly: true,
          visibleProviderSetupCommands: false
        },
        {
          id: "browser-auth",
          status: "hidden-from-default-output",
          detail: "browser/OAuth setup is never started by the connection receipt",
          receiptOnly: true,
          visibleProviderSetupCommands: false
        },
        {
          id: "provider-webhook",
          status: "hidden-from-default-output",
          detail: "provider-specific webhooks remain outside the chat setup receipt",
          receiptOnly: true,
          visibleProviderSetupCommands: false
        }
      ],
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
    expect(parsed.connect.routes).toEqual([
      expect.objectContaining({
        id: "messaging",
        commands: CHAT_MANUAL_HANDOFF_COMMANDS,
        hiddenLegacyCommands: [],
        executesInReceipt: false
      })
    ]);
    expect(parsed.connect.nextBestAction).toEqual({
      target: "messaging",
      label: "Messaging setup",
      connectionState: "next-action",
      command: "/copy-context --json",
      reason: "Create a receipt-only handoff package for manual paste while live provider setup stays outside chat.",
      setupStatus: "setup-required",
      executesInReceipt: false
    });
    expect(parsed.connect.next).toEqual([
      ...CHAT_MANUAL_HANDOFF_COMMANDS
    ]);
    expect(parsed.connect.routes.flatMap((route) => route.commands).join(" ")).not.toMatch(/slack/i);
    expect(parsed.connect.safety).toEqual({
      receiptOnly: true,
      commandOnly: true,
      noOAuth: true,
      noBrowser: true,
      noShell: true,
      noSecrets: true,
      noNetwork: true,
      noModel: true,
      runsCommands: false,
      startsOAuth: false,
      runsShell: false,
      writes: false,
      startsServer: false,
      opensBrowser: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    });
  });

  it("includes a local readiness snapshot when chat runtime supplies one", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createConnectionSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      localSnapshot: {
        protocol: "omega-chat-connection-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: { id: "session-a", projectId: "project-a" },
        terminal: { isTty: true, usingReadline: true },
        realtime: { attached: true, sessionId: "rt-1", serverUrl: "http://localhost:8787" },
        backgroundTasks: { total: 3, running: 1, done: 1, failed: 0, stale: 1, cancelled: 0 },
        setup: {
          configured: true,
          completed: true,
          realtimePolicy: "attach-on-demand",
          notificationPolicy: "permissions-watch-notify",
          smokePreference: "local-no-secret"
        },
        commands: {
          status: "/status --json",
          sessions: "/sessions --json",
          channels: "/channels --json",
          notifications: "/notifications --json",
          realtime: "/realtime --json",
          tasks: "/tasks --json"
        },
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          opensBrowser: false,
          startsOAuth: false,
          readsSecrets: false,
          liveNetwork: false,
          writes: false,
          modelTurn: false
        }
      }
    }));

    await expect(registry.dispatch("/connect remote --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      connect: {
        localSnapshot: {
          protocol: string;
          status: string;
          checksRun: boolean;
          session: { id: string; projectId: string };
          terminal: { isTty: boolean; usingReadline: boolean };
          realtime: { attached: boolean; sessionId: string; serverUrl: string };
          backgroundTasks: { total: number; running: number; done: number; stale: number };
          setup: { configured: boolean; completed: boolean; realtimePolicy: string; notificationPolicy: string; smokePreference: string };
          commands: { status: string; sessions: string; channels: string; notifications: string; realtime: string; tasks: string };
          safety: { runsCommands: boolean; runsShell: boolean; liveNetwork: boolean; writes: boolean; modelTurn: boolean };
        };
      };
    };
    expect(parsed.connect.localSnapshot).toEqual({
      protocol: "omega-chat-connection-local-snapshot/v0",
      status: "local-only",
      checksRun: false,
      session: { id: "session-a", projectId: "project-a" },
      terminal: { isTty: true, usingReadline: true },
      realtime: { attached: true, sessionId: "rt-1", serverUrl: "http://localhost:8787" },
      backgroundTasks: { total: 3, running: 1, done: 1, failed: 0, stale: 1, cancelled: 0 },
      setup: {
        configured: true,
        completed: true,
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret"
      },
      commands: {
        status: "/status --json",
        sessions: "/sessions --json",
        channels: "/channels --json",
        notifications: "/notifications --json",
        realtime: "/realtime --json",
        tasks: "/tasks --json"
      },
      safety: {
        commandOnly: true,
        runsCommands: false,
        runsShell: false,
        opensBrowser: false,
        startsOAuth: false,
        readsSecrets: false,
        liveNetwork: false,
        writes: false,
        modelTurn: false
      }
    });
  });

  it("threads latest workflow cockpit evidence into json and human connection status", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createConnectionSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getLastWorkflowReceipt: workflowReceipt
    }));

    await expect(registry.dispatch("/connect messaging --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      connect: {
        workflow: {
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
    };
    expect(parsed.connect.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /connect --json before claiming external messaging integration.",
      blocker: "needs setup: next action Inspect /connect --json before claiming external messaging integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.connect.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /connect --json before claiming external messaging integration.",
      "organs: external research 1; runtime organs 1; capability map 1; covered 3; full-stack organs yes"
    ]));

    // Human view stays plain-words: workflow evidence lives in --json only, never on the human card.
    const human = capture();
    const humanRegistry = new ChatSlashRegistry<undefined>();
    humanRegistry.register(createConnectionSlashCommand({
      io: { stdout: human.stdout },
      json: false,
      getLastWorkflowReceipt: workflowReceipt
    }));

    await expect(humanRegistry.dispatch("/connect notifications", undefined)).resolves.toBe(true);

    expect(human.text()).not.toContain("preflight blocker");
    expect(human.text()).not.toContain("organism");
    expect(human.text()).toContain("Nothing was changed by this command. Details: /connect --json");
  });

  it("classifies setup, apps, notifications, remote, and overview targets", () => {
    expect(buildChatConnectionGuideReceipt({ target: "setup onboarding" }).target.inferredKind).toBe("setup");
    expect(buildChatConnectionGuideReceipt({ target: "plugins and apps" }).target.inferredKind).toBe("apps");
    expect(buildChatConnectionGuideReceipt({ target: "notification watcher" }).target.inferredKind).toBe("notifications");
    expect(buildChatConnectionGuideReceipt({ target: "mobile remote control" }).target.inferredKind).toBe("remote");

    const overview = buildChatConnectionGuideReceipt({});
    expect(overview.target).toEqual({
      normalized: "overview",
      inferredKind: "overview"
    });
    expect(overview.routes.map((route) => route.id)).toEqual(["setup", "apps", "messaging", "notifications", "remote"]);
    expect(overview.statusCard.selected).toBeNull();
    expect(overview.statusCard.checks.map((check) => check.id)).toEqual(["setup", "apps", "messaging", "notifications", "remote"]);
    expect(overview.statusCard.checks.every((check) => check.status === "available")).toBe(true);
    expect(overview.nextBestAction).toEqual({
      target: "setup",
      label: "Setup and onboarding",
      connectionState: "next-action",
      command: "/setup verify --json",
      reason: "Verify local setup before messaging, apps, notification, or remote routing.",
      setupStatus: "ready",
      executesInReceipt: false
    });
    expect(overview.setup).toEqual({
      target: "overview",
      status: "mixed",
      connectionState: "mixed",
      detail: "terminal handoff is available; messaging, notifications, and remote control require explicit setup commands",
      nextCommands: [
        "/setup verify --json",
        "/connect setup --json",
        "/copy-context --json",
        "/handoff --json"
      ],
      receiptOnly: true
    });
    expect(overview.next).toEqual([
      "/setup verify --json",
      "/connect setup --json",
      "/copy-context --json",
      "/handoff --json"
    ]);
  });

  it("formats a short plain-words status card for humans (internals stay in --json)", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createConnectionSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/connect notifications", undefined)).resolves.toBe(true);

    const text = out.text();
    expect(text).toContain("  Connections");
    expect(text).toContain("Notifications: not checked yet — /notifications shows how Omega can alert you");
    expect(text).toContain("Next: /realtime notifications --once --json");
    expect(text).toContain("Nothing was changed by this command. Details: /connect --json");
    // release-audit vocabulary never reaches the human card
    expect(text).not.toContain("boundary");
    expect(text).not.toContain("audit");
    expect(text).not.toContain("receipt-only");
    expect(text).not.toContain("checks run=");
    // short: at most 9 content lines
    expect(text.split("\n").filter((line) => line.trim().length > 0).length).toBeLessThanOrEqual(9);
  });

  it("says for a connector what is saved and where it can be saved, in place of the overview", async () => {
    const env = { OMEGA_HOME: mkdtempSync(path.join(os.tmpdir(), "omega-connect-line-")) };
    const answer = async (line: string): Promise<string> => {
      const out = capture();
      const registry = new ChatSlashRegistry<undefined>();
      registry.register(createConnectionSlashCommand({ io: { stdout: out.stdout, env }, json: false }));
      await registry.dispatch(line, undefined);
      return out.text();
    };
    const missing = await answer("/connect GitHub");
    expect(missing).toContain("GitHub (github): not saved yet");
    expect(missing).toContain("Type /connect github in the full-screen chat");
    expect(missing).toContain("Nothing was changed");
    expect(missing).not.toContain("Messaging apps");
    expect(readdirSync(env.OMEGA_HOME)).not.toContain("config.json");

    addConnector("github", "user", { env });
    const saved = await answer("/connect github");
    expect(saved).toContain("GitHub (github): saved, needs GITHUB_PERSONAL_ACCESS_TOKEN");
    expect(saved).toContain("/mcp list");
    expect(saved).not.toContain("cannot save");

    // The guide itself, its aliases and what a program reads stay as they are.
    for (const line of ["/connect", "/connect apps", "/connect no-such-app", "/connections github"]) expect(await answer(line), line).toContain("  Connections");
    expect(JSON.parse(await answer("/connect github --json"))).toMatchObject({ connect: { target: { normalized: "github" } } });
  });

  it("overview lists one plain row per connection area", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createConnectionSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/connect", undefined)).resolves.toBe(true);

    const text = out.text();
    expect(text).toContain("Setup: ready to check — /setup verify --json confirms it");
    expect(text).toContain("Apps & tools: see what's installed with /apps");
    expect(text).toContain("Messaging apps: not set up — /copy-context prepares text you can paste anywhere");
    expect(text).toContain("Remote & mobile: not set up — /remote-control explains the options");
  });

  it("keeps provider-specific messaging setup hidden from the primary terminal receipt", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createConnectionSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/connect messaging", undefined)).resolves.toBe(true);

    const text = out.text();
    expect(text).toContain("Messaging apps: not set up — /copy-context prepares text you can paste anywhere");
    expect(text).not.toMatch(/slack/i);
    expect(text).not.toMatch(/install/i);

    const receipt = buildChatConnectionGuideReceipt({ target: "messaging" });
    expect(receipt.routes[0]?.hiddenLegacyCommands).toEqual([]);
  });
});
