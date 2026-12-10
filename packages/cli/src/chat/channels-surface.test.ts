import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  buildChatChannelsStatusReceipt,
  createChannelsSlashCommand
} from "./channels-surface.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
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
      reason: "delivery channel integration work",
      signalCount: 3,
      signals: ["channels", "messaging", "realtime"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-channels",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /channels --json before claiming delivery channel integration."]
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

describe("channels surface", () => {
  it("emits a deterministic channel status JSON receipt without running checks", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createChannelsSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/messaging-status --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      channels: {
        protocol: string;
        command: string;
        aliases: string[];
        invokedAs: string;
        status: string;
        summary: {
          channels: number;
          available: number;
          setupRequired: number;
          connectionStates: {
            connected: number;
            disconnected: number;
            nextAction: number;
          };
          setupStatus: string;
          checksRun: boolean;
          localOnly: boolean;
          receiptOnly: boolean;
          liveMessaging: string;
        };
        rows: Array<{
          id: string;
          label: string;
          status: string;
          connectionState: string;
          setupStatus: string;
          available: boolean;
          commands: string[];
          hiddenLegacyCommands: string[];
          nextSafeCommand: string;
          executesInReceipt: boolean;
        }>;
        checks: Array<{
          id: string;
          status: string;
          connectionState: string;
          setupStatus: string;
          available: boolean;
          check: string;
          nextSafeCommand: string;
          executesInReceipt: boolean;
        }>;
        nextActions: Array<{ id: string; command: string; executesInReceipt: boolean }>;
        messagingHandoff: {
          protocol: string;
          path: string[];
          localNextCommands: string[];
          liveDelivery: string;
          liveDeliveryBoundary: {
            defaultDelivery: string;
            liveDeliverySetup: string;
            providerSpecificSetup: string;
            backendIntegration: string;
            backendDelivery: string;
            cloudDelivery: string;
            visibleProviderSetupCommands: boolean;
          };
          safety: { commandsNotExecuted: boolean; startsOAuth: boolean; opensBrowser: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        next: string[];
        safety: {
          receiptOnly: boolean;
          commandOnly: boolean;
          runsCommands: boolean;
          runsShell: boolean;
          writes: boolean;
          startsServer: boolean;
          opensBrowser: boolean;
          startsOAuth: boolean;
          readsSecrets: boolean;
          liveNetwork: boolean;
          modelTurn: boolean;
          noModelTurn: boolean;
          noNetwork: boolean;
          noShell: boolean;
          noWrites: boolean;
          noOAuth: boolean;
          noBrowser: boolean;
          noSecrets: boolean;
        };
      };
    };

    expect(parsed.channels).toEqual(expect.objectContaining({
      protocol: "omega-chat-channels-status/v0",
      command: "/channels",
      aliases: ["/channel", "/messaging-status", "/remotes"],
      invokedAs: "/messaging-status",
      status: "ready",
      summary: {
        channels: 4,
        available: 3,
        setupRequired: 1,
        connectionStates: {
          connected: 2,
          disconnected: 1,
          nextAction: 1
        },
        setupStatus: "partial",
        checksRun: false,
        localOnly: true,
        receiptOnly: true,
        liveMessaging: "not-enabled-by-receipt"
      }
    }));
    expect(parsed.channels.rows.map((row) => ({
      id: row.id,
      status: row.status,
      connectionState: row.connectionState,
      setupStatus: row.setupStatus,
      available: row.available,
      nextSafeCommand: row.nextSafeCommand,
      executesInReceipt: row.executesInReceipt
    }))).toEqual([
      {
        id: "terminal",
        status: "available",
        connectionState: "connected",
        setupStatus: "ready",
        available: true,
        nextSafeCommand: "/status --json",
        executesInReceipt: false
      },
      {
        id: "messaging-app",
        status: "next-action",
        connectionState: "next-action",
        setupStatus: "setup-required",
        available: true,
        nextSafeCommand: "/copy-context --json",
        executesInReceipt: false
      },
      {
        id: "mobile-remote",
        status: "setup-required",
        connectionState: "disconnected",
        setupStatus: "setup-required",
        available: false,
        nextSafeCommand: "/remote-control --json",
        executesInReceipt: false
      },
      {
        id: "handoff-export",
        status: "available",
        connectionState: "connected",
        setupStatus: "ready",
        available: true,
        nextSafeCommand: "/handoff --json",
        executesInReceipt: false
      }
    ]);
    expect(parsed.channels.rows.find((row) => row.id === "messaging-app")?.commands).toEqual(CHAT_MANUAL_HANDOFF_COMMANDS);
    expect(parsed.channels.rows.find((row) => row.id === "messaging-app")?.hiddenLegacyCommands).toEqual([]);
    expect(parsed.channels.rows.find((row) => row.id === "mobile-remote")?.commands).toEqual([
      "/remote-control --json",
      "/realtime --json",
      "/sessions --json"
    ]);
    expect(parsed.channels.rows.find((row) => row.id === "handoff-export")?.commands).toEqual([
      "/handoff --json",
      "/export --json",
      "/sessions --json"
    ]);
    expect(parsed.channels.checks).toEqual(parsed.channels.rows.map((row) => expect.objectContaining({
      id: row.id,
      status: row.status,
      connectionState: row.connectionState,
      available: row.available,
      check: "static-local",
      nextSafeCommand: row.nextSafeCommand,
      executesInReceipt: false
    })));
    expect(parsed.channels.nextActions.map((action) => ({
      id: action.id,
      command: action.command,
      executesInReceipt: action.executesInReceipt
    }))).toEqual([
      { id: "terminal", command: "/status --json", executesInReceipt: false },
      { id: "messaging-app", command: "/copy-context --json", executesInReceipt: false },
      { id: "mobile-remote", command: "/remote-control --json", executesInReceipt: false },
      { id: "handoff-export", command: "/handoff --json", executesInReceipt: false }
    ]);
    expect(parsed.channels.messagingHandoff).toMatchObject({
      protocol: "omega-chat-messaging-handoff-path/v0",
      path: CHAT_MANUAL_HANDOFF_COMMANDS,
      localNextCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
      liveDelivery: "external-setup-required",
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
        backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup",
        safeLocalAlternatives: expect.arrayContaining(["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json", "/connect --json"]),
        explicitReceiptCommands: expect.arrayContaining(["/connect --json", "/channels --json", "/notifications --json", "/realtime --json"]),
        hiddenHumanCommands: ["/cloud", "/advisor", "/messaging-setup", "/remote-env"],
        blockedEffects: expect.objectContaining({
          startsOAuth: false,
          opensBrowser: false,
          backendDelivery: false,
          liveNetworkByDefault: false,
          modelTurn: false
        }),
        features: expect.arrayContaining([
          expect.objectContaining({ id: "live-messaging-delivery", releaseDisposition: "manual-handoff", visibleInDefaultHumanOutput: false }),
          expect.objectContaining({ id: "cloud-routing", releaseDisposition: "hidden-until-explicit-receipt", visibleInDefaultHumanOutput: false }),
          expect.objectContaining({ id: "realtime-live-probe", releaseDisposition: "explicit-live-only", visibleInDefaultHumanOutput: false })
        ])
      },
      safety: {
        commandsNotExecuted: true,
        startsOAuth: false,
        opensBrowser: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.channels.next).toEqual([
      "/status --json",
      ...CHAT_MANUAL_HANDOFF_COMMANDS,
      "/remote-control --json"
    ]);
    expect(parsed.channels.safety).toEqual({
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      startsServer: false,
      opensBrowser: false,
      startsOAuth: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      noModelTurn: true,
      noNetwork: true,
      noShell: true,
      noWrites: true,
      noOAuth: true,
      noBrowser: true,
      noSecrets: true
    });
  });

  it("formats a compact terminal channel home for humans", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createChannelsSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/channels", undefined)).resolves.toBe(true);

    const text = out.text();
    expect(text).toContain("Channels — how Omega can reach you");
    expect(text).toContain("This terminal: connected — you're chatting here now");
    expect(text).toContain("Slack / email / other apps: not set up. Omega can prepare a message for you to paste yourself.");
    expect(text).toContain("Remote or mobile: not set up — /remote-control explains the options");
    expect(text).toContain("Save / hand off this chat: ready — /handoff saves it for another terminal");
    expect(text).toContain("Next: /copy-context — copy this conversation to share it anywhere");
    expect(text).toContain("Nothing was changed by this command. Details: /channels --json");
    // release-audit vocabulary never reaches the human card (naming Slack as a paste TARGET is allowed)
    expect(text).not.toMatch(/install/i);
    expect(text).not.toContain("boundary");
    expect(text).not.toContain("audit");
    expect(text).not.toContain("receipt-only");
    expect(text).not.toContain("checks run=");
    // short: at most 9 content lines
    expect(text.split("\n").filter((line) => line.trim().length > 0).length).toBeLessThanOrEqual(9);
  });

  it("threads latest workflow cockpit evidence into json and human channel status", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createChannelsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getLastWorkflowReceipt: workflowReceipt
    }));

    await expect(registry.dispatch("/channels --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      channels: {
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
    expect(parsed.channels.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /channels --json before claiming delivery channel integration.",
      blocker: "needs setup: next action Inspect /channels --json before claiming delivery channel integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.channels.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /channels --json before claiming delivery channel integration.",
      "organs: external research 1; runtime organs 1; capability map 1; covered 3; full-stack organs yes"
    ]));

    const human = capture();
    const humanRegistry = new ChatSlashRegistry<undefined>();
    humanRegistry.register(createChannelsSlashCommand({
      io: { stdout: human.stdout },
      json: false,
      getLastWorkflowReceipt: workflowReceipt
    }));

    await expect(humanRegistry.dispatch("/channels", undefined)).resolves.toBe(true);

    // Human view stays plain-words: workflow evidence lives in --json only, never on the human card.
    expect(human.text()).not.toContain("preflight blocker");
    expect(human.text()).not.toContain("organism");
    expect(human.text()).toContain("Nothing was changed by this command. Details: /channels --json");
  });

  it("includes a local channel snapshot when chat runtime supplies one", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createChannelsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      localSnapshot: {
        protocol: "omega-chat-channels-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: { id: "session-a", projectId: "project-a" },
        terminal: { isTty: true, usingReadline: true },
        realtime: { attached: true, sessionId: "rt-1", serverUrl: "http://localhost:8787" },
        backgroundTasks: { total: 4, running: 2, done: 1, failed: 1, stale: 0, cancelled: 0 },
        setup: {
          configured: true,
          completed: true,
          realtimePolicy: "attach-on-demand",
          notificationPolicy: "permissions-watch-notify",
          smokePreference: "local-no-secret"
        },
        commands: {
          status: "/status --json",
          copyContext: "/copy-context --json",
          notifications: "/notifications --json",
          handoff: "/handoff --json",
          sessions: "/sessions --json",
          realtime: "/realtime --json"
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

    await expect(registry.dispatch("/channels --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      channels: {
        summary: {
          liveMessaging: string;
          setupPolicy?: { configured: boolean; completed: boolean; realtimePolicy: string; notificationPolicy: string; smokePreference: string };
        };
        localSnapshot: {
          protocol: string;
          status: string;
          checksRun: boolean;
          session: { id: string; projectId: string };
          terminal: { isTty: boolean; usingReadline: boolean };
          realtime: { attached: boolean; sessionId: string; serverUrl: string };
          backgroundTasks: { total: number; running: number; done: number; failed: number; stale: number; cancelled: number };
          setup: { configured: boolean; completed: boolean; realtimePolicy: string; notificationPolicy: string; smokePreference: string };
          commands: {
            status: string;
            copyContext: string;
            notifications: string;
            handoff: string;
            sessions: string;
            realtime: string;
          };
          safety: { commandOnly: boolean; runsCommands: boolean; runsShell: boolean; liveNetwork: boolean; writes: boolean; modelTurn: boolean };
        };
      };
    };
    expect(parsed.channels.summary.liveMessaging).toBe("setup-policy-configured");
    expect(parsed.channels.summary.setupPolicy).toEqual({
      configured: true,
      completed: true,
      realtimePolicy: "attach-on-demand",
      notificationPolicy: "permissions-watch-notify",
      smokePreference: "local-no-secret"
    });
    expect(parsed.channels.localSnapshot).toEqual({
      protocol: "omega-chat-channels-local-snapshot/v0",
      status: "local-only",
      checksRun: false,
      session: { id: "session-a", projectId: "project-a" },
      terminal: { isTty: true, usingReadline: true },
      realtime: { attached: true, sessionId: "rt-1", serverUrl: "http://localhost:8787" },
      backgroundTasks: { total: 4, running: 2, done: 1, failed: 1, stale: 0, cancelled: 0 },
      setup: {
        configured: true,
        completed: true,
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret"
      },
      commands: {
        status: "/status --json",
        copyContext: "/copy-context --json",
        notifications: "/notifications --json",
        handoff: "/handoff --json",
        sessions: "/sessions --json",
        realtime: "/realtime --json"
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

  it("keeps the local channel snapshot in --json only (human card stays plain)", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createChannelsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      localSnapshot: {
        protocol: "omega-chat-channels-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: { id: "session-human", projectId: "project-human" },
        terminal: { isTty: false, usingReadline: false },
        realtime: { attached: false },
        backgroundTasks: { total: 1, running: 1, done: 0, failed: 0, stale: 0, cancelled: 0 },
        setup: {
          configured: true,
          completed: true,
          realtimePolicy: "terminal-streaming-passive",
          notificationPolicy: "permissions-watch-on-demand",
          smokePreference: "skip"
        },
        commands: {
          status: "/status --json",
          copyContext: "/copy-context --json",
          notifications: "/notifications --json",
          handoff: "/handoff --json",
          sessions: "/sessions --json",
          realtime: "/realtime --json"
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

    await expect(registry.dispatch("/channels", undefined)).resolves.toBe(true);

    expect(out.text()).not.toContain("session=session-human");
    expect(out.text()).not.toContain("setup policy");
    expect(out.text()).toContain("Channels — how Omega can reach you");
  });

  it("keeps channel rows stable for palette and release receipts", () => {
    const receipt = buildChatChannelsStatusReceipt();

    expect(receipt.rows.map((row) => row.id)).toEqual([
      "terminal",
      "messaging-app",
      "mobile-remote",
      "handoff-export"
    ]);
    expect(receipt.rows.find((row) => row.id === "messaging-app")?.commands.join(" ")).not.toMatch(/slack/i);
    expect(receipt.rows.find((row) => row.id === "messaging-app")?.commands.join(" ")).not.toMatch(/install/i);
    expect(receipt.rows.find((row) => row.id === "messaging-app")).toEqual(expect.objectContaining({
      status: "next-action",
      connectionState: "next-action",
      available: true,
      setupStatus: "setup-required"
    }));
    expect(receipt.rows.find((row) => row.id === "messaging-app")?.hiddenLegacyCommands).toEqual([]);
    expect(receipt.messagingHandoff.protocol).toBe("omega-chat-messaging-handoff-path/v0");
    expect(receipt.messagingHandoff.safety.liveNetwork).toBe(false);
    expect(receipt.nextActions.every((action) => action.executesInReceipt === false)).toBe(true);
    expect(receipt.safety.modelTurn).toBe(false);
    expect(receipt.safety.liveNetwork).toBe(false);
    expect(receipt.safety.noOAuth).toBe(true);
  });

  it("rejects unexpected arguments with a command-only error receipt", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createChannelsSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/remotes now --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      commandError: {
        protocol: string;
        token: string;
        reason: string;
        args: string;
        valid: string[];
        next: { help: string; commandsJson: string };
      };
    };
    expect(parsed.commandError).toEqual(expect.objectContaining({
      protocol: "omega-chat-command-error/v0",
      token: "/remotes",
      reason: "unexpected-arguments",
      args: "now --json",
      valid: ["--json"],
      next: {
        help: "/help channels",
        commandsJson: "/commands channels --json"
      }
    }));
  });

  it("tells a human who typed extra arguments to retry the plain command, not a JSON dump", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createChannelsSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/channels slack", undefined)).resolves.toBe(true);

    const text = out.text();
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    expect(lines[0]).toBe("  Command not run: /channels doesn't take arguments.");
    expect(lines[1]).toBe("  Try: /channels"); // the plain command is the retry — --json stays a demoted detail
    expect(text.indexOf("Try: /channels")).toBeLessThan(text.indexOf("--json"));
    expect(text).toContain("/help channels");
  });
});
