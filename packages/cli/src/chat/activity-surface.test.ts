import { describe, expect, it } from "vitest";
import {
  buildChatActivityReceipt,
  createActivitySlashCommand,
  formatChatActivityReceipt
} from "./activity-surface.js";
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
      reason: "activity progress integration work",
      signalCount: 3,
      signals: ["activity", "loading", "queue"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-activity",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /activity --json before claiming live activity progress readiness."]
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

describe("activity surface", () => {
  it("emits a command-only JSON receipt for loading states and active-turn input policy", async () => {
    const out = capture();
    const command = createActivitySlashCommand({
      io: { stdout: out.stdout },
      json: false,
      isTty: true,
      usingReadline: true,
      rich: true,
      terminalColumns: 96,
      maxRetries: 3,
      getModel: () => "fixture-model",
      getTurn: () => 0,
      getQueueSnapshot: () => ({
        protocol: "omega-chat-active-turn-queue/v0",
        status: "active",
        activeTurn: true,
        totals: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
        items: [{
          id: 1,
          input: "/status --json",
          preview: "/status --json",
          kind: "command-only-slash",
          disposition: "consume",
          drain: "after-active-turn",
          token: "/status",
          turnEffect: "command-only"
        }],
        policy: {
          commandOnlySlash: "drain-after-active-turn",
          promptText: "next-model-turn",
          modelTurnSlash: "next-model-turn",
          unknownSlash: "next-model-turn",
          stopCancel: "abort-active-turn"
        },
        inspect: { command: "/queue --json", activity: "/activity --json", status: "/status --json" },
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          writes: false,
          liveNetwork: false,
          readsSecrets: false,
          modelTurn: false
        }
      })
    });

    await command.run("/loading --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      activity: {
        protocol: string;
        command: string;
        aliases: readonly string[];
        invokedAs: string;
        terminal: { isTty: boolean; usingReadline: boolean; rich: boolean; columns: number };
        indicator: {
          enabled: boolean;
          rendering: string;
          frameSequence: readonly string[];
          clearsBeforeStreamingText: boolean;
          sample: { frame: string; visibleLine: string };
        };
        summary: { phases: string; stateGuide: string; activeTurnInput: string; stopCancel: string; failureRecovery: string; commandHub: string };
        loadingStates: readonly string[];
        phases: Array<{ phase: string; state: string; phaseLabel: string; label: string; hint: string }>;
        stateGuide: Array<{
          state: string;
          lifecycle: string;
          indicatorState: string;
          terminalState: string;
          phase: string;
          busy: boolean;
          spinner: string;
          inputMode: string;
          primaryCommand: string;
          terminal: string;
          userHint: string;
          commands: readonly string[];
        }>;
        terminalUi: {
          protocol: string;
          command: string;
          aliases: readonly string[];
          loadingStates: readonly string[];
          defaultState: string;
          render: {
            indicatorEnabled: boolean;
            rendering: string;
            spinnerFrames: readonly string[];
            showElapsed: boolean;
            statuslineSafe: boolean;
            clearsBeforeStreamingText: boolean;
            clearBeforeAssistantText: boolean;
            sampleLine: string;
          };
          fields: readonly string[];
          states: Array<{
            id: string;
            phases: readonly string[];
            lifecycle: string;
            indicatorState: string;
            busy: boolean;
            spinner: string;
            showElapsed: boolean;
            interruptible: boolean;
            inputMode: string;
            clearsBeforeStreamingText: boolean;
            queuesNextTurnInput: boolean;
            drainsCommandOnlySlash: boolean;
            canRetry: boolean;
            retry: { showAttempt: boolean; boundedByMaxRetries: boolean; nextAttemptQueued: boolean };
            blocked: { needsUserAction: boolean; reasonField: string };
            recovery: { recoverable: boolean; commands: readonly string[]; previewCommand: string | null; modelTurnCommand: string | null };
            fields: readonly string[];
            statusline: string;
            guidance: string;
            commands: readonly string[];
	          }>;
	          lineContract: {
	            activityLine: string;
	            statusline: string;
	            queueChip: string;
	            clearBeforeAssistantText: boolean;
	            staleAfterMs: number;
	            maxWidth: string;
	            overflow: string;
	          };
	          stateTransitions: Array<{
	            from: string;
	            to: string;
	            phase: string;
	            visible: string;
	            statusline: string;
	            inputMode: string;
	          }>;
	          queuePolicy: Record<string, string>;
	          recoveryPolicy: { failed: readonly string[]; interrupted: readonly string[]; previewCommand: string; retryCommand: string };
	          recoveryCards: Array<{
	            id: string;
	            state: string;
	            title: string;
	            spinner: string;
	            automaticReplay: boolean;
	            preservesPartialText: boolean;
	            primaryCommand: string;
	            secondaryCommands: readonly string[];
	          }>;
	          safety: Record<string, boolean>;
	        };
        activeTurnInput: {
          protocol: string;
          stopCommands: readonly string[];
          summary: { active: string; stopCancel: string; commandOnlySlash: string; queuedInput: string; emptyInput: string; recoveryCommands: string };
          recoveryCommands: readonly string[];
          stopCancel: { commands: readonly string[]; behavior: string; queuesCommand: boolean; dispatchesSlash: boolean };
          queuedInput: { promptText: string; modelTurnSlash: string; unknownSlash: string; commandOnlySlash: string; emptyInput: string };
          commandOnlySlashDrainsAfterTurn: boolean;
          promptTextQueuesAfterTurn: boolean;
          modelTurnSlashQueuesAfterTurn: boolean;
          unknownSlashQueuesAfterTurn: boolean;
          examples: Array<{ input: string; disposition: string; interrupt: boolean; afterTurnCommand: boolean; token?: string; turnEffect?: string; notice?: string }>;
        };
        queue: {
          protocol: string;
          status: string;
          activeTurn: boolean;
          totals: { queued: number; afterTurnCommands: number; nextTurnInputs: number; loopCommands: number };
          items: Array<{ id: number; kind: string; input: string; drain: string; token?: string }>;
          inspect: { command: string; activity: string; status: string };
          safety: Record<string, boolean>;
        };
        queueSummary: {
          status: string;
          activeTurn: boolean;
          queued: number;
          afterTurnCommands: number;
          nextTurnInputs: number;
          loopCommands: number;
          visible: string;
          nextItem: { id: number; kind: string; drain: string; preview: string } | null;
          manage: readonly string[];
        };
        recovery: {
          protocol: string;
          afterFailure: { summary: string; commands: readonly string[] };
          afterInterrupt: { summary: string; commands: readonly string[] };
          safety: Record<string, boolean>;
        };
        next: readonly string[];
        safety: { receiptOnly: boolean; commandOnly: boolean; runsCommands: boolean; runsShell: boolean; writes: boolean; liveNetwork: boolean; readsSecrets: boolean; modelTurn: boolean };
      };
    };

    expect(parsed.activity).toEqual(expect.objectContaining({
      protocol: "omega-chat-activity/v0",
      command: "/activity",
      aliases: ["/loading", "/working"],
      invokedAs: "/loading"
    }));
    expect(parsed.activity.terminal).toEqual({
      isTty: true,
      usingReadline: true,
      rich: true,
      columns: 96
    });
    expect(parsed.activity.indicator).toEqual(expect.objectContaining({
      enabled: true,
      rendering: "transient-single-line",
      frameSequence: ["-", "\\", "|", "/"],
      clearsBeforeStreamingText: true,
      sample: expect.objectContaining({
        frame: "-",
        visibleLine: expect.stringContaining("[queued] turn 1 queued: waiting for model")
      })
    }));
    expect(parsed.activity.summary).toEqual(expect.objectContaining({
      phases: expect.stringContaining("waiting -> thinking -> tool -> composing"),
      stateGuide: "terminal states: queued, running, streaming, retrying, blocked, recovery; phases: waiting, thinking, tool, composing",
      activeTurnInput: expect.stringContaining("safe inspect slash input can run immediately"),
      stopCancel: expect.stringContaining("/stop and /cancel abort"),
      failureRecovery: expect.stringContaining("provider, tool, or interrupted turn failure"),
      commandHub: expect.stringContaining("/now shows the current cockpit")
    }));
    expect(parsed.activity.loadingStates).toEqual(["queued", "running", "streaming", "retrying", "blocked", "recovery"]);
    expect(parsed.activity.phases).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "waiting", state: "queued", phaseLabel: "Queued for model", label: "turn 1 queued: waiting for model" }),
      expect.objectContaining({ phase: "thinking", state: "running", phaseLabel: "Thinking", label: "turn 1 thinking" }),
      expect.objectContaining({ phase: "tool", state: "running", phaseLabel: "Running tool", label: "turn 1 running tool: tool" }),
      expect.objectContaining({ phase: "composing", state: "streaming", phaseLabel: "Streaming answer", label: "turn 1 streaming answer" }),
      expect.objectContaining({ phase: "retrying", state: "retrying", phaseLabel: "Retrying", label: "turn 1 retrying provider request" }),
      expect.objectContaining({ phase: "blocked", state: "blocked", phaseLabel: "Needs action", label: "turn 1 needs action" })
    ]));
    expect(parsed.activity.stateGuide).toEqual([
      expect.objectContaining({ state: "waiting", lifecycle: "active", indicatorState: "queued", terminalState: "queued", busy: true, spinner: "frames", inputMode: "queue-next-turn", commands: ["/now --json", "/actions --json", "/status --json", "/activity --json", "/stop", "/cancel"] }),
      expect.objectContaining({ state: "thinking", lifecycle: "active", indicatorState: "running", terminalState: "running", busy: true }),
      expect.objectContaining({ state: "streaming", lifecycle: "active", indicatorState: "streaming", terminalState: "streaming", terminal: expect.stringContaining("activity line clears") }),
      expect.objectContaining({ state: "tool", lifecycle: "active", indicatorState: "running", terminalState: "running", userHint: expect.stringContaining("no background server job") }),
      expect.objectContaining({ state: "retrying", lifecycle: "active", indicatorState: "retrying", terminalState: "retrying", primaryCommand: "/status --json", userHint: expect.stringContaining("attempt/maxAttempts") }),
      expect.objectContaining({ state: "failed", lifecycle: "settled", indicatorState: "blocked", terminalState: "recovery", spinner: "none", commands: expect.arrayContaining(["/retry", "/retry --json", "/activity --json", "/actions --json"]) }),
      expect.objectContaining({ state: "interrupted", lifecycle: "settled", indicatorState: "blocked", terminalState: "recovery", terminal: expect.stringContaining("preserving partial text") })
    ]);
    expect(parsed.activity.terminalUi).toEqual(expect.objectContaining({
      protocol: "omega-chat-terminal-loading-ui/v0",
      command: "/activity --json",
      aliases: ["/loading", "/working"],
      loadingStates: ["queued", "running", "streaming", "retrying", "blocked", "recovery"],
      defaultState: "queued",
      render: expect.objectContaining({
        indicatorEnabled: true,
        rendering: "transient-single-line",
        spinnerFrames: ["-", "\\", "|", "/"],
        showElapsed: true,
        statuslineSafe: true,
        clearsBeforeStreamingText: true,
        clearBeforeAssistantText: true,
        sampleLine: expect.stringContaining("[queued] turn 1 queued: waiting for model")
      }),
	      fields: expect.arrayContaining(["state", "phase", "elapsedMs", "attempt", "maxAttempts", "partialText", "inputMode"]),
	      lineContract: {
	        activityLine: "transient-single-line",
	        statusline: "persistent-when-enabled",
	        queueChip: "queue=<total>/<next-turn>next/<after-turn>cmd",
	        clearBeforeAssistantText: true,
	        staleAfterMs: 1500,
	        maxWidth: "terminal-columns",
	        overflow: "truncate-middle"
	      },
	      stateTransitions: expect.arrayContaining([
	        expect.objectContaining({ from: "start", to: "queued", phase: "waiting", inputMode: "queue-next-turn" }),
	        expect.objectContaining({ from: "running", to: "streaming", phase: "composing", visible: expect.stringContaining("clear the activity line") }),
	        expect.objectContaining({ from: "streaming", to: "recovery", phase: "failed", statusline: "recovery: failed turn", inputMode: "accept-command" }),
	        expect.objectContaining({ from: "running", to: "recovery", phase: "interrupted", visible: expect.stringContaining("preserve partial text") })
	      ]),
	      queuePolicy: {
	        promptText: "queue-next-turn",
        modelTurnSlash: "queue-next-turn",
        unknownSlash: "queue-next-turn",
        commandOnlySlash: "drain-command-after-turn",
        stopCancel: "abort-active-turn",
        emptyInput: "consume"
      },
      recoveryPolicy: {
        failed: ["/retry", "/retry --json", "/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json", "/actions --json", "/queue --json", "/queue clear"],
        interrupted: ["/retry", "/retry --json", "/history --json", "/rewind 1 --json", "/activity --json", "/now --json", "/actions --json", "/status --json", "/queue --json", "/queue clear"],
	        previewCommand: "/retry --json",
	        retryCommand: "/retry"
	      },
	      recoveryCards: [
	        {
	          id: "failed-turn",
	          state: "recovery",
	          title: "Turn failed",
	          spinner: "none",
	          automaticReplay: false,
	          preservesPartialText: true,
	          primaryCommand: "/retry --json",
	          secondaryCommands: ["/retry", "/queue --json", "/status --json", "/actions --json"]
	        },
	        {
	          id: "interrupted-turn",
	          state: "recovery",
	          title: "Turn stopped",
	          spinner: "none",
	          automaticReplay: false,
	          preservesPartialText: true,
	          primaryCommand: "/now --json",
	          secondaryCommands: ["/retry --json", "/queue --json", "/status --json", "/actions --json"]
	        }
	      ],
	      safety: expect.objectContaining({
	        commandOnly: true,
        runsCommands: false,
        runsShell: false,
        liveNetwork: false,
        modelTurn: false
      })
    }));
    expect(parsed.activity.terminalUi.states).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "queued",
        phases: ["waiting"],
        busy: true,
        spinner: "frames",
        inputMode: "queue-next-turn",
        queuesNextTurnInput: true,
        drainsCommandOnlySlash: true,
        fields: expect.arrayContaining(["attempt", "maxAttempts", "elapsedMs"]),
        commands: expect.arrayContaining(["/stop", "/cancel"])
      }),
      expect.objectContaining({
        id: "running",
        phases: ["thinking", "tool"],
        busy: true,
        fields: expect.arrayContaining(["toolName", "toolIndex"])
      }),
      expect.objectContaining({
        id: "streaming",
        phases: ["composing"],
        indicatorState: "streaming",
        clearsBeforeStreamingText: true,
        fields: expect.arrayContaining(["partialText", "toolCount"])
      }),
      expect.objectContaining({
        id: "retrying",
        indicatorState: "retrying",
        retry: { showAttempt: true, boundedByMaxRetries: true, nextAttemptQueued: true },
        blocked: { needsUserAction: false, reasonField: "reason" },
        fields: expect.arrayContaining(["attempt", "maxAttempts", "reason"])
      }),
      expect.objectContaining({
        id: "blocked",
        busy: false,
        spinner: "none",
        blocked: { needsUserAction: true, reasonField: "reason" },
        guidance: expect.stringContaining("Stop spinning")
      }),
      expect.objectContaining({
        id: "recovery",
        lifecycle: "settled",
        busy: false,
        canRetry: true,
        recovery: {
          recoverable: true,
          commands: ["/retry", "/retry --json", "/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json", "/actions --json", "/queue --json", "/queue clear"],
          previewCommand: "/retry --json",
          modelTurnCommand: "/retry"
        }
      })
    ]));
    expect(parsed.activity.activeTurnInput).toEqual(expect.objectContaining({
      protocol: "omega-chat-active-turn-input-policy/v0",
      stopCommands: ["/stop", "/cancel"],
      summary: expect.objectContaining({
        stopCancel: "/stop and /cancel abort the active turn and are consumed",
        commandOnlySlash: expect.stringContaining("safe inspect slash input"),
        queuedInput: expect.stringContaining("stay queued locally as the next turn"),
        recoveryCommands: expect.stringContaining("deterministic active-turn recovery commands")
      }),
      recoveryCommands: ["/activity --json", "/now --json", "/queue --json", "/retry --json", "/stop", "/cancel"],
      stopCancel: {
        commands: ["/stop", "/cancel"],
        behavior: "abort-active-turn",
        queuesCommand: false,
        dispatchesSlash: false
      },
      queuedInput: {
        promptText: "next-model-turn",
        modelTurnSlash: "next-model-turn",
        unknownSlash: "next-model-turn",
        immediateInspectSlash: "live-inspect",
        commandOnlySlash: "drain-after-active-turn",
        emptyInput: "consume"
      },
      commandOnlySlashDrainsAfterTurn: true,
      promptTextQueuesAfterTurn: true,
      modelTurnSlashQueuesAfterTurn: true,
      unknownSlashQueuesAfterTurn: true
    }));
    expect(parsed.activity.activeTurnInput.examples).toEqual(expect.arrayContaining([
      expect.objectContaining({ input: "/stop", disposition: "consume", interrupt: true, token: "/stop" }),
      expect.objectContaining({ input: "write the tests next", disposition: "queue", interrupt: false }),
      expect.objectContaining({ input: "/status --json", disposition: "consume", immediateCommand: true, afterTurnCommand: false, token: "/status", turnEffect: "command-only" }),
      expect.objectContaining({ input: "/actions --json", disposition: "consume", afterTurnCommand: true, token: "/actions", turnEffect: "command-only" }),
      expect.objectContaining({ input: "/review src/chat", disposition: "queue", turnEffect: "model-turn" }),
      expect.objectContaining({ input: "/unknown", disposition: "queue", token: "/unknown" })
    ]));
    expect(parsed.activity.queue).toEqual(expect.objectContaining({
      protocol: "omega-chat-active-turn-queue/v0",
      status: "active",
      activeTurn: true,
      totals: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
      inspect: { command: "/queue --json", activity: "/activity --json", status: "/status --json" },
      safety: expect.objectContaining({ commandOnly: true, modelTurn: false })
    }));
    expect(parsed.activity.queue.items).toEqual([
      expect.objectContaining({ id: 1, kind: "command-only-slash", input: "/status --json", drain: "after-active-turn", token: "/status" })
    ]);
    expect(parsed.activity.queueSummary).toEqual({
      status: "active",
      activeTurn: true,
      queued: 1,
      afterTurnCommands: 1,
      nextTurnInputs: 0,
      loopCommands: 0,
      statusChip: "status=active-queued",
      queueChip: "queue=1/0next/1cmd",
      visible: "active turn live; 1 local item (0 next-turn, 1 after-turn command)",
      nextItem: {
        id: 1,
        kind: "command-only-slash",
        drain: "after-active-turn",
        preview: "/status --json"
      },
      manage: ["/queue --json", "/queue clear", "/queue remove <id>"]
    });
    expect(parsed.activity.recovery).toMatchObject({
      protocol: "omega-chat-recovery-next-commands/v0",
      afterFailure: {
        summary: expect.stringContaining("provider or tool errors"),
        commands: ["/retry", "/retry --json", "/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json", "/actions --json", "/queue --json", "/queue clear"]
      },
      afterInterrupt: {
        commands: ["/retry", "/retry --json", "/history --json", "/rewind 1 --json", "/activity --json", "/now --json", "/actions --json", "/status --json", "/queue --json", "/queue clear"]
      },
      safety: {
        commandOnly: true,
        runsCommands: false,
        runsShell: false,
        writes: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.activity.next).toEqual(expect.arrayContaining([
      "/activity --json",
      "/queue --json",
      "/queue clear",
      "/queue remove <id>",
      "/terminal-setup --json",
      "/statusline on",
      "/retry",
      "/history --json",
      "/stop",
      "/cancel"
    ]));
    expect(parsed.activity.safety).toEqual({
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    });
  });

  it("keeps the indicator enabled on a TTY even when rich reply rendering is off", () => {
    const receipt = buildChatActivityReceipt({
      isTty: true,
      usingReadline: true,
      rich: false,
      activityIndicatorEnabled: true,
      maxRetries: 2,
      getModel: () => "fixture-model",
      getTurn: () => 0
    });

    expect(receipt.terminal).toEqual({
      isTty: true,
      usingReadline: true,
      rich: false
    });
    expect(receipt.indicator.enabled).toBe(true);
  });

  it("threads workflow cockpit evidence through JSON and human activity receipts", async () => {
    const out = capture();
    const command = createActivitySlashCommand({
      io: { stdout: out.stdout },
      json: false,
      isTty: false,
      usingReadline: false,
      rich: false,
      maxRetries: 2,
      getModel: () => "fixture-model",
      getTurn: () => 1,
      getLastWorkflowReceipt: workflowReceipt
    });

    await command.run("/loading --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      activity: {
        workflow: {
          summary: string;
          blocker?: string;
          last: { available: boolean };
        };
      };
    };
    expect(parsed.activity.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /activity --json before claiming live activity progress readiness.",
      blocker: "needs setup: next action Inspect /activity --json before claiming live activity progress readiness.",
      last: { available: true }
    });

    const receipt = buildChatActivityReceipt({
      isTty: false,
      usingReadline: false,
      rich: false,
      maxRetries: 2,
      getModel: () => "fixture-model",
      getTurn: () => 1,
      getLastWorkflowReceipt: workflowReceipt
    });
    const human = formatChatActivityReceipt(receipt, false);
    expect(human).toContain("workflow  needs setup: next action Inspect /activity --json before claiming live activity progress readiness.");
    expect(human).toContain("inspect=/route last --json");
    expect(human).toContain("control=/route elastic|auto|direct|organism|society");
  });

  it("reports total attempts as retry budget plus the first try", () => {
    const receipt = buildChatActivityReceipt({
      isTty: true,
      usingReadline: true,
      rich: true,
      maxRetries: 2,
      getModel: () => "fixture-model",
      getTurn: () => 0
    });

    expect(receipt.indicator.sample.visibleLine).toContain("attempt=1/3");
    expect(receipt.phases.find((phase) => phase.phase === "thinking")?.hint).toContain("attempt=1/3");
    expect(receipt.phases.find((phase) => phase.phase === "retrying")?.hint).toContain("attempt=2/3");
  });

  it("renders human activity guidance for terminal loading and queued input", () => {
    const receipt = buildChatActivityReceipt({
      isTty: false,
      usingReadline: false,
      rich: false,
      maxRetries: 2,
      getModel: () => "fixture-model",
      getTurn: () => 2
    });
    const human = formatChatActivityReceipt(receipt, false);

    expect(human).toContain("── activity"); // themed section rule (Phase 7 scale-out)
    expect(human).toContain("indicator disabled | transient-single-line | clears before streamed text");
    expect(human).toContain("commands  /now shows the current cockpit, /actions shows after-turn shortcuts, /retry replays the latest user request, and /status shows session detail.");
    expect(human).toContain("queued    waiting   Queued for model turn 3 queued: waiting for model");
    expect(human).toContain("running   thinking  Thinking         turn 3 thinking");
    expect(human).toContain("streaming composing Streaming answer turn 3 streaming answer");
    expect(human).toContain("states    queued -> running -> streaming -> retrying -> blocked -> recovery");
    expect(human).toContain("state hints:");
    expect(human).toContain("waiting     active  queued    request accepted; waiting for the first model event");
    expect(human).toContain("streaming   active  streaming assistant text is printing live; the activity line clears before content");
    expect(human).toContain("tool        active  running   a model-requested tool call is running or a tool result is being rendered");
    expect(human).toContain("failed      settled blocked   the turn ended with an error and the chat session is ready for recovery commands");
    expect(human).toContain("interrupted settled blocked   the turn was stopped by Ctrl-C, /stop, or /cancel after preserving partial text");
	    expect(human).toContain("terminal ui:");
	    expect(human).toContain("render    transient-single-line | elapsed=yes | statusline-safe=yes | clear-before-text=yes");
	    expect(human).toContain("line      activity=transient-single-line | statusline=persistent-when-enabled | chip=queue=<total>/<next-turn>next/<after-turn>cmd | stale=1500ms | overflow=truncate-middle");
	    expect(human).toContain("queued    active  busy=yes spinner=frames input=queue-next-turn");
	    expect(human).toContain("retrying  active  busy=yes spinner=frames input=queue-next-turn");
	    expect(human).toContain("blocked   active  busy=no spinner=none   input=accept-command");
	    expect(human).toContain("recovery  settled busy=no spinner=none   input=accept-command");
	    expect(human).toContain("transitions:");
	    expect(human).toContain("start     -> queued    waiting     queued: waiting for first model event");
	    expect(human).toContain("running   -> streaming composing   streaming: assistant text is printing");
	    expect(human).toContain("streaming -> recovery  failed      recovery: failed turn");
	    expect(human).toContain("recovery cards:");
	    expect(human).toContain("failed-turn      Turn failed | primary=/retry --json | secondary=/retry | /queue --json | /status --json | /actions --json | replay=manual");
	    expect(human).toContain("interrupted-turn Turn stopped | primary=/now --json | secondary=/retry --json | /queue --json | /status --json | /actions --json | replay=manual");
	    expect(human).toContain("queue     status=idle queue=0/0next/0cmd active=no no active turn; 0 local items (0 next-turn, 0 after-turn commands)");
    expect(human).toContain("queued    next=none");
    expect(human).toContain("manage    /queue --json | /queue clear | /queue remove <id>");
    expect(human).toContain("queues    prompt text, model-turn slash input, and unknown slash input stay queued locally as the next turn; inspect or clear them with /queue");
    expect(human).toContain("commands  safe inspect slash input such as /status, /now, /activity, and /queue can run during the active turn; other command-only slash input such as /actions drains after the turn settles");
    expect(human).toContain("stops     /stop | /cancel - /stop and /cancel abort the active turn and are consumed");
    expect(human).toContain("recovery  /activity --json | /now --json | /queue --json | /retry --json | /stop | /cancel");
    expect(human).toContain("/status --json         consume live-inspect");
    expect(human).toContain("/actions --json        consume after-turn-command");
    expect(human).toContain("/review src/chat       queue");
    expect(human).toContain("recovery after failure:");
    expect(human).toContain("failed    /retry queues the latest user request again after provider or tool errors; /retry --json previews first, /queue --json checks queued follow-ups, /status and /now inspect, and /actions shows shortcuts.");
    expect(human).toContain("stopped   After /stop or /cancel, the partial transcript is preserved; use /now, /status, and /queue --json before revising the prompt or retrying.");
    expect(human).toContain("/retry | /retry --json | /history --json | /last | /rewind 1 --json | /status --json | /activity --json | /now --json | /actions --json | /queue --json | /queue clear");
    expect(human).toContain("receipt  no model turn | no shell | no network | no writes | no secret reads");
  });

  it("themes the activity receipt without ANSI width shear (Phase 7 scale-out)", () => {
    const receipt = buildChatActivityReceipt({
      isTty: false, usingReadline: false, rich: false, maxRetries: 2,
      getModel: () => "fixture-model", getTurn: () => 2
    });
    const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");
    const plain = formatChatActivityReceipt(receipt, false, false);
    const colored = formatChatActivityReceipt(receipt, false, true);
    expect(colored).not.toBe(plain); // the rule + muted section labels carry color
    expect(stripAnsi(colored)).toBe(plain); // ...but the visible text is identical (no shear)
    // --json ignores color
    expect(formatChatActivityReceipt(receipt, true, true)).toBe(formatChatActivityReceipt(receipt, true, false));
  });

  it("rejects unexpected args without starting work", async () => {
    const out = capture();
    const command = createActivitySlashCommand({
      io: { stdout: out.stdout },
      json: true,
      isTty: false,
      usingReadline: false,
      rich: false,
      maxRetries: 1,
      getModel: () => "fixture-model",
      getTurn: () => 0
    });

    await command.run("/activity now --json", undefined as never);

    expect(JSON.parse(out.text()) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/activity",
        reason: "unexpected-arguments",
        args: "now --json",
        valid: ["--json"]
      })
    });
  });
});
