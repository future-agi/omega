import { CHAT_ACTIVE_TURN_RECOVERY_COMMANDS } from "./active-turn-input.js";
import {
  ACTIVITY_ALIASES,
  ACTIVITY_STOP_COMMANDS,
  ACTIVITY_TERMINAL_LOADING_STATES,
  CHAT_ACTIVITY_STATE_GUIDE
} from "./activity-surface.js";
import { CHAT_FAILURE_RECOVERY_COMMANDS } from "./retry-surface.js";

export const CHAT_LIVE_TERMINAL_UX_PROTOCOL = "omega-chat-live-terminal-ux/v0";

export const CHAT_LIVE_TERMINAL_LOADING_STATES = [
  "waiting",
  "thinking",
  "tool",
  "composing",
  "retrying",
  "blocked"
] as const;

export const CHAT_LIVE_TERMINAL_TERMINAL_STATES = ACTIVITY_TERMINAL_LOADING_STATES;

export const CHAT_LIVE_TERMINAL_SETTLED_STATES = [
  "failed",
  "interrupted"
] as const;

export const CHAT_LIVE_TERMINAL_VISIBLE_CHROME = {
  activityLine: {
    visibility: "transient",
    render: "single-terminal-row",
    command: "/activity --json",
    aliases: ACTIVITY_ALIASES,
    clearsBeforeStreamingText: true,
    states: ["queued", "running", "streaming", "retrying", "blocked"] as const
  },
  statusline: {
    visibility: "persistent",
    render: "bottom-statusline",
    text: "status=<queued|running|streaming|retrying|blocked>",
    updatesOn: ["turn-start", "activity-change", "stream-start", "retry", "failure", "interrupt", "settle"] as const
  },
  queueChip: {
    visibility: "persistent",
    render: "statusline-chip",
    text: "queue=<total>/<next-turn>next/<after-turn>cmd",
    empty: "queue=0/0next/0cmd",
    updatesOn: ["enqueue-next-turn", "enqueue-after-turn-command", "drain", "interrupt", "settle"] as const
  },
  streamingText: {
    firstTextAction: "clear-transient-activity-line",
    render: "append-live-deltas",
    finalRender: "append-missing-suffix-only",
    duplicateStreamedText: false
  }
} as const;

export const CHAT_LIVE_TERMINAL_RECOVERY_CARDS = [
  {
    state: "failed",
    lifecycle: "settled",
    card: "failed-turn-recovery",
    statusline: "status=blocked",
    title: "Turn failed",
    summary: "show compact error, keep partial transcript, and wait for an explicit recovery command",
    primaryCommand: "/retry --json",
    modelTurnCommand: "/retry",
    inspectCommands: ["/history --json", "/last", "/status --json", "/activity --json", "/now --json"] as const,
    automaticReplay: false
  },
  {
    state: "interrupted",
    lifecycle: "settled",
    card: "interrupted-turn-recovery",
    statusline: "status=blocked",
    title: "Turn interrupted",
    summary: "preserve any streamed text, show stopped state, and leave the next action to the operator",
    primaryCommand: "/retry --json",
    modelTurnCommand: "/retry",
    inspectCommands: ["/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json"] as const,
    automaticReplay: false
  }
] as const;

export const CHAT_LIVE_TERMINAL_STATE_TRANSITIONS = [
  {
    from: "idle",
    event: "prompt-submitted",
    to: "waiting",
    terminalState: "queued",
    render: "show-transient-activity-line-and-persistent-statusline"
  },
  {
    from: "waiting",
    event: "model-started",
    to: "thinking",
    terminalState: "running",
    render: "update-activity-line-statusline-and-queue-chip"
  },
  {
    from: "thinking",
    event: "tool-call-started",
    to: "tool",
    terminalState: "running",
    render: "show-tool-activity-with-local-terminal-evidence"
  },
  {
    from: "tool",
    event: "tool-finished",
    to: "thinking",
    terminalState: "running",
    render: "return-to-thinking-with-queue-chip-unchanged"
  },
  {
    from: "thinking|tool",
    event: "answer-delta",
    to: "composing",
    terminalState: "streaming",
    render: "clear-transient-activity-line-before-text"
  },
  {
    from: "composing",
    event: "answer-delta",
    to: "composing",
    terminalState: "streaming",
    render: "append-live-text-delta"
  },
  {
    from: "waiting|thinking|tool|composing",
    event: "transient-error",
    to: "retrying",
    terminalState: "retrying",
    render: "show-bounded-retry-activity-line"
  },
  {
    from: "waiting|thinking|tool|composing|retrying",
    event: "turn-failed",
    to: "failed",
    terminalState: "recovery",
    render: "clear-activity-line-and-show-failed-recovery-card"
  },
  {
    from: "waiting|thinking|tool|composing|retrying",
    event: "interrupt",
    to: "interrupted",
    terminalState: "recovery",
    render: "clear-activity-line-and-show-interrupted-recovery-card"
  },
  {
    from: "composing",
    event: "turn-complete",
    to: "idle",
    terminalState: "idle",
    render: "append-missing-suffix-only-clear-activity-line-and-drain-after-turn-commands"
  }
] as const;

export interface ChatLiveTerminalUxReceipt {
  readonly protocol: typeof CHAT_LIVE_TERMINAL_UX_PROTOCOL;
  readonly sourceCommand: string;
  readonly priorityStage: "chat-ux";
  readonly status: "visible";
  readonly activityCommand: "/activity --json";
  readonly activityAliases: typeof ACTIVITY_ALIASES;
  readonly actionsCommand: "/actions --json";
  readonly statusCommand: "/status --json";
  readonly terminalSetupCommand: "/terminal-setup --json";
  readonly recoveryCommands: typeof CHAT_ACTIVE_TURN_RECOVERY_COMMANDS;
  readonly failureRecoveryCommands: typeof CHAT_FAILURE_RECOVERY_COMMANDS;
  readonly stopCommands: typeof ACTIVITY_STOP_COMMANDS;
  readonly loadingStates: typeof CHAT_LIVE_TERMINAL_LOADING_STATES;
  readonly terminalStates: typeof CHAT_LIVE_TERMINAL_TERMINAL_STATES;
  readonly settledStates: typeof CHAT_LIVE_TERMINAL_SETTLED_STATES;
  readonly phaseSequence: typeof CHAT_LIVE_TERMINAL_LOADING_STATES;
  readonly stateGuide: typeof CHAT_ACTIVITY_STATE_GUIDE;
  readonly stateTransitions: typeof CHAT_LIVE_TERMINAL_STATE_TRANSITIONS;
  readonly visibleChrome: typeof CHAT_LIVE_TERMINAL_VISIBLE_CHROME;
  readonly queuePolicy: {
    readonly commandOnlySlash: "drain-after-active-turn";
    readonly promptText: "queue-next-turn";
    readonly modelTurnSlash: "queue-next-turn";
    readonly unknownSlash: "queue-next-turn";
    readonly stopCancel: "abort-active-turn";
  };
  readonly activeTurn: {
    readonly activityLine: "transient-single-row";
    readonly statusline: "status=<queued|running|streaming|retrying|blocked>";
    readonly statuslineVisibility: "persistent";
    readonly queueChip: "queue=<total>/<next-turn>next/<after-turn>cmd";
    readonly queueChipVisibility: "persistent";
    readonly commandOnlySlash: "drains-after-active-turn";
    readonly promptText: "queued-as-next-turn";
    readonly stopCancel: "aborts-current-turn-not-queued";
  };
  readonly streaming: {
    readonly clearsActivityLineBeforeText: true;
    readonly firstTextAction: "clear-transient-activity-line";
    readonly finalRender: "append-missing-suffix-only";
    readonly duplicateStreamedText: false;
  };
  readonly recovery: {
    readonly settledStatus: "blocked";
    readonly automaticReplay: false;
    readonly cards: typeof CHAT_LIVE_TERMINAL_RECOVERY_CARDS;
    readonly previewCommand: "/retry --json";
    readonly modelTurnCommand: "/retry";
    readonly inspect: readonly ["/history --json", "/last", "/status --json", "/activity --json"];
  };
  readonly deterministic: {
    readonly source: "local-chat-loop-state";
    readonly transitionTable: "stateTransitions";
    readonly queueOrdering: "after-turn-commands-before-next-turn-prompts";
    readonly retryReplay: "explicit-operator-command-only";
    readonly backendDelivery: "hidden";
  };
  readonly deliveryBoundary: {
    readonly messaging: "hidden";
    readonly appDelivery: "hidden";
    readonly liveDeliveryChecked: false;
    readonly oauthStarted: false;
    readonly browserOpened: false;
    readonly network: false;
  };
  readonly visibleIn: readonly ["/now", "/home", "/status", "/actions", "/activity"];
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export function buildChatLiveTerminalUxReceipt(sourceCommand: string): ChatLiveTerminalUxReceipt {
  return {
    protocol: CHAT_LIVE_TERMINAL_UX_PROTOCOL,
    sourceCommand,
    priorityStage: "chat-ux",
    status: "visible",
    activityCommand: "/activity --json",
    activityAliases: ACTIVITY_ALIASES,
    actionsCommand: "/actions --json",
    statusCommand: "/status --json",
    terminalSetupCommand: "/terminal-setup --json",
    recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
    failureRecoveryCommands: CHAT_FAILURE_RECOVERY_COMMANDS,
    stopCommands: ACTIVITY_STOP_COMMANDS,
    loadingStates: CHAT_LIVE_TERMINAL_LOADING_STATES,
    terminalStates: CHAT_LIVE_TERMINAL_TERMINAL_STATES,
    settledStates: CHAT_LIVE_TERMINAL_SETTLED_STATES,
    phaseSequence: CHAT_LIVE_TERMINAL_LOADING_STATES,
    stateGuide: CHAT_ACTIVITY_STATE_GUIDE,
    stateTransitions: CHAT_LIVE_TERMINAL_STATE_TRANSITIONS,
    visibleChrome: CHAT_LIVE_TERMINAL_VISIBLE_CHROME,
    queuePolicy: {
      commandOnlySlash: "drain-after-active-turn",
      promptText: "queue-next-turn",
      modelTurnSlash: "queue-next-turn",
      unknownSlash: "queue-next-turn",
      stopCancel: "abort-active-turn"
    },
    activeTurn: {
      activityLine: "transient-single-row",
      statusline: "status=<queued|running|streaming|retrying|blocked>",
      statuslineVisibility: "persistent",
      queueChip: "queue=<total>/<next-turn>next/<after-turn>cmd",
      queueChipVisibility: "persistent",
      commandOnlySlash: "drains-after-active-turn",
      promptText: "queued-as-next-turn",
      stopCancel: "aborts-current-turn-not-queued"
    },
    streaming: {
      clearsActivityLineBeforeText: true,
      firstTextAction: "clear-transient-activity-line",
      finalRender: "append-missing-suffix-only",
      duplicateStreamedText: false
    },
    recovery: {
      settledStatus: "blocked",
      automaticReplay: false,
      cards: CHAT_LIVE_TERMINAL_RECOVERY_CARDS,
      previewCommand: "/retry --json",
      modelTurnCommand: "/retry",
      inspect: ["/history --json", "/last", "/status --json", "/activity --json"]
    },
    deterministic: {
      source: "local-chat-loop-state",
      transitionTable: "stateTransitions",
      queueOrdering: "after-turn-commands-before-next-turn-prompts",
      retryReplay: "explicit-operator-command-only",
      backendDelivery: "hidden"
    },
    deliveryBoundary: {
      messaging: "hidden",
      appDelivery: "hidden",
      liveDeliveryChecked: false,
      oauthStarted: false,
      browserOpened: false,
      network: false
    },
    visibleIn: ["/now", "/home", "/status", "/actions", "/activity"],
    next: [
      "/activity --json",
      "/actions --json",
      "/status --json",
      "/terminal-setup --json",
      "/now --json",
      "/retry --json",
      "/stop",
      "/cancel"
    ],
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

export function formatLiveTerminalUxOneLine(receipt: ChatLiveTerminalUxReceipt): string {
  return [
    `loading ${receipt.loadingStates.join(" -> ")}`,
    `states ${receipt.terminalStates.join(" -> ")}`,
    `activity ${receipt.visibleChrome.activityLine.visibility} visible`,
    `statusline ${receipt.activeTurn.statuslineVisibility} ${receipt.activeTurn.statusline}`,
    `queue chip ${receipt.activeTurn.queueChipVisibility} ${receipt.activeTurn.queueChip}`,
    "queue command-only drains after turn; prompts queue next turn",
    `stream ${receipt.streaming.firstTextAction}; final render ${receipt.streaming.finalRender}`,
    `recovery cards ${receipt.recovery.cards.map((card) => card.state).join("/")}; auto replay=${receipt.recovery.automaticReplay}`,
    `transitions ${receipt.deterministic.source} deterministic`,
    "delivery backend/app hidden",
    `stop ${receipt.stopCommands.join(" | ")}`,
    `recover ${receipt.failureRecoveryCommands.slice(0, 4).join(" | ")}; preview ${receipt.recovery.previewCommand} | run ${receipt.recovery.modelTurnCommand}`
  ].join(" | ");
}
