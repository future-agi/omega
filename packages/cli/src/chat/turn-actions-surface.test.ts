import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  buildChatTurnActionsReceipt,
  createTurnActionsSlashCommand,
  FIRST_RUN_ACTION_COMMANDS,
  formatPostTurnActionFooter
} from "./turn-actions-surface.js";
import {
  CHAT_COMMAND_GUIDE_LOOP,
  CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
  displayChatCommandForHuman
} from "./command-center.js";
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

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "actions guidance integration work",
      signalCount: 3,
      signals: ["actions", "handoff", "task-tree"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-actions",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /actions --json before claiming after-turn action readiness."]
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

describe("turn actions surface", () => {
  it("builds the shared post-turn footer text", () => {
    expect(formatPostTurnActionFooter()).toBe("Next: /copy | /last | /now | /diff | /test [command] | /release checklist | /handoff | /actions");
  });

  it("emits a command-only JSON receipt for after-turn shortcuts", async () => {
    const out = capture();
    const command = createTurnActionsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getAssistantText: () => "assistant reply",
      getEditCount: () => 2
    });

    await command.run("/shortcuts --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      actions: {
        protocol: string;
        command: string;
        aliases: string[];
        invokedAs: string;
        status: string;
        assistant: { available: boolean; chars: number };
        edits: { reviewable: boolean; count: number };
        footer: { text: string; suppressedIn: string[] };
        liveTerminalUx: {
          protocol: string;
          sourceCommand: string;
          priorityStage: string;
          loadingStates: string[];
          queuePolicy: Record<string, string>;
          stopCommands: string[];
          recoveryCommands: string[];
          failureRecoveryCommands: string[];
          safety: Record<string, boolean>;
        };
        operatorLiveSummary: {
          state: string;
          activeTurn: { visible: boolean; status: string; command: string; reason: string };
          queue: { status: string; command: string; policy: Record<string, string> };
          recovery: { preview: string; run: string; stop: readonly string[]; inspect: readonly string[] };
          nextCommand: string;
          noSideEffects: Record<string, boolean>;
        };
        operatorHints: {
          state: string;
          loading: string;
          queue: string;
          recovery: string;
          commandHints: string[];
          boundary: string;
        };
        commandGuide: {
          protocol: string;
          status: string;
          sourceCommand: string;
          releaseV1Priority: string[];
          guideLoop: string[];
          humanGuideLoop: string[];
          firstRunPath: string[];
          humanFirstRunPath: string[];
          shipPath: string[];
          humanShipPath: string[];
          startWork: string[];
          backendBoundary: {
            defaultMessagingDelivery: string;
            backendHeavyFeatures: string;
            safeLocalAlternatives: string[];
          };
          safety: Record<string, boolean>;
        };
        priority: {
          protocol: string;
          sourceCommand: string;
          policy: string;
          stages: Array<{ order: number; id: string; label: string; ownerCommand: string }>;
          next: string[];
          safety: Record<string, boolean>;
        };
        groups: Array<{ id: string; commands: string[]; when: string }>;
        next: string[];
        safety: Record<string, boolean>;
      };
    };

    expect(parsed.actions).toEqual(expect.objectContaining({
      protocol: "omega-chat-turn-actions/v0",
      command: "/actions",
      aliases: ["/shortcuts", "/after-turn"],
      invokedAs: "/shortcuts",
      status: "ready",
      mode: "post-turn",
      assistant: { available: true, chars: 15 },
      edits: { reviewable: true, count: 2 }
    }));
    expect(parsed.actions.footer).toEqual(expect.objectContaining({
      text: "Next: /copy | /last | /now | /diff | /test [command] | /release checklist | /handoff | /actions",
      suppressedIn: ["--json", "non-interactive-output"]
    }));
    expect(parsed.actions.liveTerminalUx).toMatchObject({
      protocol: "omega-chat-live-terminal-ux/v0",
      sourceCommand: "/actions --json",
      priorityStage: "chat-ux",
      loadingStates: ["waiting", "thinking", "tool", "composing", "retrying", "blocked"],
      queuePolicy: expect.objectContaining({
        commandOnlySlash: "drain-after-active-turn",
        promptText: "queue-next-turn",
        stopCancel: "abort-active-turn"
      }),
      stopCommands: ["/stop", "/cancel"],
      recoveryCommands: ["/activity --json", "/now --json", "/queue --json", "/retry --json", "/stop", "/cancel"],
      failureRecoveryCommands: expect.arrayContaining(["/retry --json", "/status --json", "/activity --json", "/now --json"]),
      safety: expect.objectContaining({ commandOnly: true, runsCommands: false, liveNetwork: false, modelTurn: false })
    });
    expect(parsed.actions.operatorLiveSummary).toEqual({
      state: "post-turn-ready",
      activeTurn: {
        visible: false,
        status: "not-inspected",
        command: "/activity --json",
        reason: "/actions is a command receipt; inspect the active turn with /activity --json"
      },
      queue: {
        status: "inspect-only",
        command: "/queue --json",
        policy: {
          commandOnlySlash: "drain-after-active-turn",
          promptText: "queue-next-turn",
          modelTurnSlash: "queue-next-turn",
          unknownSlash: "queue-next-turn",
          stopCancel: "abort-active-turn"
        }
      },
      recovery: {
        preview: "/retry --json",
        run: "/retry",
        stop: ["/stop", "/cancel"],
        inspect: ["/history --json", "/last", "/status --json", "/activity --json"]
      },
      nextCommand: "/copy",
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
    expect(parsed.actions.operatorHints).toEqual({
      state: "post-turn ready; assistant=available edits=2",
      loading: "waiting -> thinking -> tool -> composing -> retrying -> blocked | terminal queued -> running -> streaming -> retrying -> blocked -> recovery | inspect /activity --json",
      queue: "inspect /queue --json | command-only slash drains after active turn | prompts queue next turn",
      recovery: "active /activity --json | /now --json | /queue --json | /retry --json | /stop | /cancel | failed /retry | /retry --json | /history --json | /last",
      commandHints: ["/copy", "/last", "/now --json", "/diff --json", "/test [command]", "/release checklist --json", "/handoff --json", "/components --json", "/actions --json", "/help actions"],
      boundary: "local action receipt only; no backend delivery, shell, network, writes, or model turn"
    });
    expect(parsed.actions.commandGuide).toEqual({
      protocol: "omega-chat-actions-command-guide/v0",
      status: "cohesive",
      sourceCommand: "/actions --json",
      releaseV1Priority: ["first-run setup", "live status", "component audit", "manual handoff", "release readiness", "actions"],
      guideLoop: [...CHAT_COMMAND_GUIDE_LOOP],
      humanGuideLoop: CHAT_COMMAND_GUIDE_LOOP.map(displayChatCommandForHuman),
      firstRunPath: [...CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS],
      humanFirstRunPath: CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS.map(displayChatCommandForHuman),
      shipPath: ["/components --json", "/copy-context --json", "/release checklist --json", "/actions --json"],
      humanShipPath: ["/components", "/copy-context", "/release checklist", "/actions"],
      startWork: ["type a task directly", "/ask <question>", "/code <task>", "/review [scope]", "/add <path>"],
      backendBoundary: {
        defaultMessagingDelivery: "manual-paste",
        backendHeavyFeatures: "hidden-from-actions",
        safeLocalAlternatives: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
      },
      safety: {
        commandOnly: true,
        receiptOnly: true,
        localChatLayerOnly: true,
        runsCommands: false,
        writes: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.actions.priority).toEqual(expect.objectContaining({
      protocol: "omega-chat-release-priority/v0",
      sourceCommand: "/actions --json",
      policy: "pm-ordered-release-slices",
      next: ["/instructions --json", "/components --json", "/activity --json", "/commands --json", "/release checklist --json"],
      stages: [
        expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
        expect.objectContaining({ order: 2, id: "required-components", ownerCommand: "/components --json" }),
        expect.objectContaining({ order: 3, id: "chat-ux", ownerCommand: "/activity --json" }),
        expect.objectContaining({ order: 4, id: "slash-commands", ownerCommand: "/commands --json" }),
        expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
      ],
      safety: expect.objectContaining({
        commandOnly: true,
        localChatLayerOnly: true,
        runsCommands: false,
        liveNetwork: false,
        modelTurn: false
      })
    }));
    expect(parsed.actions.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "capture", commands: ["/copy", "/last"] }),
      expect.objectContaining({ id: "review", commands: ["/diff --json", "/undo --json", "/redo --json"] }),
      expect.objectContaining({ id: "verify", commands: ["/test [command]", "/release checklist --json"] }),
      expect.objectContaining({ id: "components", commands: ["/components --json", "/framework --json", "/capabilities --json", "/tools --json", "/mcp list --json", "/memory --json", "/realtime --json", "/society --json", "/tasks --json", "/permissions --json", "/health --json"] }),
      expect.objectContaining({ id: "handoff", commands: ["/copy-context --json", "/handoff --json"] })
    ]));
    expect(parsed.actions.next).toEqual(expect.arrayContaining([
      "/copy",
      "/last",
      "/now --json",
      "/diff --json",
      "/test [command]",
      "/release checklist --json",
      "/handoff --json",
      "/components --json",
      "/home",
      "/quickstart",
      "/commands --json",
      "/help <query>",
      "/actions --json",
      "/help actions"
    ]));
    expect(parsed.actions.safety).toEqual({
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      readsFiles: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    });
  });

  it("renders a first-run command center without claiming work was executed", () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const human = buildChatTurnActionsReceipt({
      invokedAs: "/actions",
      assistantText: "",
      editCount: 0
    });
    const out = capture();
    const command = createTurnActionsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getAssistantText: () => "",
      getEditCount: () => 0
    });

    expect(human.status).toBe("waiting-for-assistant");
    expect(human.mode).toBe("first-run");
    command.run("/actions", undefined as never);
    expect(out.text()).toContain("action center:");
    expect(out.text()).toContain("state    : first-run waiting; action shortcuts unlock after assistant output or edits");
    expect(out.text()).toContain("live ux  : state=first-run-waiting active=not-inspected next=/home | queue=inspect-only /queue --json | recovery=/retry --json then /retry | no side effects");
    expect(out.text()).toContain("guide    : /home -> /now -> /quickstart -> /commands -> /help <query> -> /actions");
    expect(out.text()).toContain("ship     : /components -> /copy-context -> /release checklist -> /actions");
    expect(out.text()).toContain("work     : type a task directly | /ask <question> | /code <task> | /review [scope] | /add <path>");
    expect(out.text()).toContain(`setup    : ${CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS.map(displayChatCommandForHuman).join(" | ")}`);
    expect(out.text()).toContain("parts    : /components | /framework | /capabilities | /tools | /mcp list | /memory | /realtime | /society | /tasks | /permissions | /health");
    expect(out.text()).toContain("live     : /activity | /queue | /status | /now | /terminal-setup");
    expect(out.text()).toContain("loading  : waiting -> thinking -> tool -> composing -> retrying -> blocked | terminal queued -> running -> streaming -> retrying -> blocked -> recovery | inspect /activity --json");
    expect(out.text()).toContain("queue    : inspect /queue --json | command-only slash drains after active turn | prompts queue next turn");
    expect(out.text()).toContain("recovery : active /activity --json | /now --json | /queue --json | /retry --json | /stop | /cancel | failed /retry | /retry --json | /history --json | /last");
    expect(out.text()).toContain("commands : /home | /now | /quickstart | /commands | /help <query> | /actions");
    expect(out.text()).toContain(`message  : ${CHAT_MANUAL_HANDOFF_COMMANDS.map(displayChatCommandForHuman).join(" | ")}`);
    expect(out.text()).toContain(`Next: ${FIRST_RUN_ACTION_COMMANDS.map(displayChatCommandForHuman).join(" | ")} | /actions`);
    expect(out.text()).not.toContain("/connect messaging --json");
    expect(out.text()).toContain("context  : /context next | /add <path> | /read-only <path> | /copy-context");
    expect(out.text()).toContain("waiting  : response/review/verify/handoff shortcuts unlock after an assistant response or edit");
    expect(out.text()).toContain("status   : assistant=waiting edits=0");
    expect(out.text()).toContain("boundary : local action receipt only; no backend delivery, shell, network, writes, or model turn");
    expect(out.text()).toContain("priority : 1. First-run setup -> 2. Live status -> 3. Component audit -> 4. Manual handoff -> 5. Release readiness -> 6. Actions");
    expect(out.text()).toContain("Search: /help actions");
  });

  it("renders post-turn action state with queue, recovery, and command hints", () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const out = capture();
    const command = createTurnActionsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getAssistantText: () => "assistant",
      getEditCount: () => 1
    });

    command.run("/actions", undefined as never);

    expect(out.text()).toContain("after-turn actions:");
    expect(out.text()).toContain("state    : post-turn ready; assistant=available edits=1");
    expect(out.text()).toContain("live ux  : state=post-turn-ready active=not-inspected next=/copy | queue=inspect-only /queue --json | recovery=/retry --json then /retry | no side effects");
    expect(out.text()).toContain("guide    : /home -> /now -> /quickstart -> /commands -> /help <query> -> /actions");
    expect(out.text()).toContain("ship     : /components -> /copy-context -> /release checklist -> /actions");
    expect(out.text()).toContain("response : /copy | /last");
    expect(out.text()).toContain("review   : /diff | /undo | /redo");
    expect(out.text()).toContain("queue    : inspect /queue --json | command-only slash drains after active turn | prompts queue next turn");
    expect(out.text()).toContain("parts    : /components | /framework | /capabilities | /tools | /mcp list | /memory | /realtime | /society | /tasks | /permissions | /health");
    expect(out.text()).toContain("recovery : active /activity --json | /now --json | /queue --json | /retry --json | /stop | /cancel | failed /retry | /retry --json | /history --json | /last");
    expect(out.text()).toContain("hints    : /copy | /last | /now | /diff | /test [command] | /release checklist | /handoff | /components | /actions | /help actions");
    expect(out.text()).toContain("boundary : local action receipt only; no backend delivery, shell, network, writes, or model turn");
  });

  it("threads workflow cockpit evidence through JSON and human action receipts", async () => {
    const jsonOut = capture();
    const jsonCommand = createTurnActionsSlashCommand({
      io: { stdout: jsonOut.stdout },
      json: false,
      getAssistantText: () => "assistant reply",
      getEditCount: () => 1,
      getLastWorkflowReceipt: workflowReceipt
    });

    await jsonCommand.run("/after-turn --json", undefined as never);

    const parsed = JSON.parse(jsonOut.text()) as {
      actions: {
        invokedAs: string;
        workflow: {
          summary: string;
          blocker?: string;
          last: { available: boolean };
        };
      };
    };
    expect(parsed.actions).toMatchObject({
      invokedAs: "/after-turn",
      workflow: {
        summary: "needs setup: next action Inspect /actions --json before claiming after-turn action readiness.",
        blocker: "needs setup: next action Inspect /actions --json before claiming after-turn action readiness.",
        last: { available: true }
      }
    });

    const humanOut = capture();
    const humanCommand = createTurnActionsSlashCommand({
      io: { stdout: humanOut.stdout },
      json: false,
      getAssistantText: () => "assistant reply",
      getEditCount: () => 1,
      getLastWorkflowReceipt: workflowReceipt
    });

    await humanCommand.run("/actions", undefined as never);

    expect(humanOut.text()).toContain("workflow : needs setup: next action Inspect /actions --json before claiming after-turn action readiness.");
    expect(humanOut.text()).toContain("inspect=/route last --json");
    expect(humanOut.text()).toContain("control=/route elastic|auto|direct|organism|society");
  });

  it("rejects unexpected arguments", async () => {
    const out = capture();
    const command = createTurnActionsSlashCommand({
      io: { stdout: out.stdout },
      json: true,
      getAssistantText: () => "ok",
      getEditCount: () => 0
    });

    await command.run("/after-turn now --json", undefined as never);

    expect(JSON.parse(out.text()) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/after-turn",
        reason: "unexpected-arguments",
        args: "now",
        detail: "/actions accepts only --json"
      })
    });
  });
});
