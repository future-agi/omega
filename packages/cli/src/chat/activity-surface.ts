import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  describeChatActivity,
  renderChatActivityFrame,
  type ChatActivityDescriptor,
  type ChatActivityPhase,
  type ChatActivityState
} from "./activity-indicator.js";
import {
  CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
  resolveActiveTurnInputLine,
  type ChatActiveTurnInputDisposition
} from "./active-turn-input.js";
import {
  emptyChatActiveTurnQueueSnapshot,
  formatChatActiveTurnQueueChip,
  formatChatActiveTurnQueueStatusChip,
  type ChatActiveTurnQueueSnapshot
} from "./active-turn-command-queue.js";
import { commandPaletteRecords, type ChatCommandTurnEffect } from "./command-palette.js";
import { CHAT_FAILURE_RECOVERY_COMMANDS } from "./retry-surface.js";
import type { ChatCommandIo } from "./types.js";
import { chatStyle, sectionRule, resolveChatColor } from "./theme.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const ACTIVITY_PROTOCOL = "omega-chat-activity/v0";
const ACTIVITY_TERMINAL_UI_PROTOCOL = "omega-chat-terminal-loading-ui/v0";
export const ACTIVITY_ALIASES = ["/loading", "/working"] as const;
export const ACTIVITY_FRAME_SEQUENCE = ["-", "\\", "|", "/"] as const;
export const ACTIVITY_STOP_COMMANDS = ["/stop", "/cancel"] as const;
const ACTIVITY_COMMAND_HUB = {
  now: "/now --json",
  actions: "/actions --json",
  retryPreview: "/retry --json",
  retry: "/retry",
  status: "/status --json",
  activity: "/activity --json"
} as const;
const ACTIVITY_ACTIVE_INSPECT_COMMANDS = [
  ACTIVITY_COMMAND_HUB.now,
  ACTIVITY_COMMAND_HUB.actions,
  ACTIVITY_COMMAND_HUB.status,
  ACTIVITY_COMMAND_HUB.activity
] as const;
const ACTIVITY_ACTIVE_TURN_COMMANDS = [
  ...ACTIVITY_ACTIVE_INSPECT_COMMANDS,
  ...ACTIVITY_STOP_COMMANDS
] as const;
export const ACTIVITY_TERMINAL_LOADING_STATES = [
  "queued",
  "running",
  "streaming",
  "retrying",
  "blocked",
  "recovery"
] as const;
const ACTIVITY_FAILURE_RECOVERY_COMMANDS = [
  ...CHAT_FAILURE_RECOVERY_COMMANDS,
  ACTIVITY_COMMAND_HUB.actions,
  "/queue --json",
  "/queue clear"
] as const;
const ACTIVITY_INTERRUPT_RECOVERY_COMMANDS = [
  "/retry",
  "/retry --json",
  "/history --json",
  "/rewind 1 --json",
  "/activity --json",
  "/now --json",
  "/actions --json",
  "/status --json",
  "/queue --json",
  "/queue clear"
] as const;
export const CHAT_ACTIVITY_STATE_GUIDE = [
  {
    state: "waiting",
    lifecycle: "active",
    indicatorState: "queued",
    terminalState: "queued",
    phase: "waiting",
    busy: true,
    spinner: "frames",
    inputMode: "queue-next-turn",
    primaryCommand: "/stop",
    terminal: "request accepted; waiting for the first model event",
    userHint: "Prompt text waits as the next turn; /status, /now, /activity, and /queue inspect live; /stop or /cancel interrupts.",
    commands: ACTIVITY_ACTIVE_TURN_COMMANDS
  },
  {
    state: "thinking",
    lifecycle: "active",
    indicatorState: "running",
    terminalState: "running",
    phase: "thinking",
    busy: true,
    spinner: "frames",
    inputMode: "queue-next-turn",
    primaryCommand: "/stop",
    terminal: "model work is active and no answer text has printed yet",
    userHint: "Use /status or /now to inspect; command-only shortcuts like /actions drain after this turn, not during streaming.",
    commands: ACTIVITY_ACTIVE_TURN_COMMANDS
  },
  {
    state: "streaming",
    lifecycle: "active",
    indicatorState: "streaming",
    terminalState: "streaming",
    phase: "composing",
    busy: true,
    spinner: "frames",
    inputMode: "queue-next-turn",
    primaryCommand: "/stop",
    terminal: "assistant text is printing live; the activity line clears before content",
    userHint: "The spinner clears before assistant text; new prompt text queues locally as the next model turn.",
    commands: [...ACTIVITY_ACTIVE_INSPECT_COMMANDS, "/last", ...ACTIVITY_STOP_COMMANDS]
  },
  {
    state: "tool",
    lifecycle: "active",
    indicatorState: "running",
    terminalState: "running",
    phase: "tool",
    busy: true,
    spinner: "frames",
    inputMode: "queue-next-turn",
    primaryCommand: "/stop",
    terminal: "a model-requested tool call is running or a tool result is being rendered",
    userHint: "Tool output is local terminal evidence; /status and /now inspect with no background server job implied.",
    commands: [...ACTIVITY_ACTIVE_INSPECT_COMMANDS, "/tools --json", ...ACTIVITY_STOP_COMMANDS]
  },
  {
    state: "retrying",
    lifecycle: "active",
    indicatorState: "retrying",
    terminalState: "retrying",
    phase: "retrying",
    busy: true,
    spinner: "frames",
    inputMode: "queue-next-turn",
    primaryCommand: "/status --json",
    terminal: "a transient provider or tool error occurred and the next bounded attempt is queued",
    userHint: "Show attempt/maxAttempts and the compact error; use /status or /now to inspect, or /stop to cancel the whole turn.",
    commands: [...ACTIVITY_ACTIVE_INSPECT_COMMANDS, "/retry --json", ...ACTIVITY_STOP_COMMANDS]
  },
  {
    state: "failed",
    lifecycle: "settled",
    indicatorState: "blocked",
    terminalState: "recovery",
    phase: "blocked",
    busy: false,
    spinner: "none",
    inputMode: "accept-command",
    primaryCommand: "/retry --json",
    terminal: "the turn ended with an error and the chat session is ready for recovery commands",
    userHint: "Preview with /retry --json, inspect /queue --json, replay with /retry, then use /actions.",
    commands: ACTIVITY_FAILURE_RECOVERY_COMMANDS
  },
  {
    state: "interrupted",
    lifecycle: "settled",
    indicatorState: "blocked",
    terminalState: "recovery",
    phase: "blocked",
    busy: false,
    spinner: "none",
    inputMode: "accept-command",
    primaryCommand: "/retry --json",
    terminal: "the turn was stopped by Ctrl-C, /stop, or /cancel after preserving partial text",
    userHint: "Use /now or /status to inspect partial state, /queue --json for queued follow-ups, then revise or use /retry.",
    commands: ACTIVITY_INTERRUPT_RECOVERY_COMMANDS
  }
] as const;

export interface ActivitySlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly isTty: boolean;
  readonly usingReadline: boolean;
  readonly rich: boolean;
  readonly activityIndicatorEnabled?: boolean;
  readonly terminalColumns?: number;
  readonly maxRetries: number;
  readonly getModel: () => string;
  readonly getTurn: () => number;
  readonly getQueueSnapshot?: () => ChatActiveTurnQueueSnapshot;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatActivityReceipt {
  readonly protocol: typeof ACTIVITY_PROTOCOL;
  readonly command: "/activity";
  readonly aliases: typeof ACTIVITY_ALIASES;
  readonly source: "chat-activity-surface";
  readonly invokedAs: string;
  readonly generatedAt: string;
  readonly terminal: {
    readonly isTty: boolean;
    readonly usingReadline: boolean;
    readonly rich: boolean;
    readonly columns?: number;
  };
  readonly indicator: {
    readonly enabled: boolean;
    readonly rendering: "transient-single-line";
    readonly frameSequence: typeof ACTIVITY_FRAME_SEQUENCE;
    readonly clearsBeforeStreamingText: true;
    readonly sample: {
      readonly frame: string;
      readonly visibleLine: string;
    };
  };
  readonly summary: {
    readonly phases: string;
    readonly stateGuide: string;
    readonly activeTurnInput: string;
    readonly stopCancel: string;
    readonly failureRecovery: string;
    readonly commandHub: string;
  };
  readonly loadingStates: typeof ACTIVITY_TERMINAL_LOADING_STATES;
  readonly phases: readonly ChatActivityPhaseView[];
  readonly stateGuide: typeof CHAT_ACTIVITY_STATE_GUIDE;
  readonly terminalUi: ChatActivityTerminalUi;
  readonly activeTurnInput: ChatActiveTurnInputPolicy;
  readonly queue: ChatActiveTurnQueueSnapshot;
  readonly queueSummary: ChatActivityQueueSummary;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly recovery: ChatActivityRecoveryPolicy;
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

export interface ChatActivityPhaseView {
  readonly phase: ChatActivityPhase;
  readonly state: ChatActivityState;
  readonly phaseLabel: string;
  readonly label: string;
  readonly hint: string;
}

export type ChatActivityTerminalLoadingStateId = typeof ACTIVITY_TERMINAL_LOADING_STATES[number];
export type ChatActivityTerminalPhase = ChatActivityPhase | "failed" | "interrupted";
export type ChatActivityTerminalField =
  | "state"
  | "phase"
  | "label"
  | "hint"
  | "elapsedMs"
  | "turn"
  | "model"
  | "attempt"
  | "maxAttempts"
  | "toolName"
  | "toolIndex"
  | "toolCount"
  | "reason"
  | "lastError"
  | "partialText"
  | "commands"
  | "inputMode";
export type ChatActivityTerminalInputMode =
  | "queue-next-turn"
  | "drain-command-after-turn"
  | "abort-active-turn"
  | "accept-command";

export interface ChatActivityTerminalUi {
  readonly protocol: typeof ACTIVITY_TERMINAL_UI_PROTOCOL;
  readonly command: "/activity --json";
  readonly aliases: typeof ACTIVITY_ALIASES;
  readonly loadingStates: typeof ACTIVITY_TERMINAL_LOADING_STATES;
  readonly defaultState: "queued";
  readonly render: {
    readonly indicatorEnabled: boolean;
    readonly rendering: "transient-single-line";
    readonly spinnerFrames: typeof ACTIVITY_FRAME_SEQUENCE;
    readonly showElapsed: true;
    readonly statuslineSafe: true;
    readonly clearsBeforeStreamingText: true;
    readonly clearBeforeAssistantText: true;
    readonly sampleLine: string;
  };
  readonly fields: readonly ChatActivityTerminalField[];
  readonly states: readonly ChatActivityTerminalLoadingState[];
  readonly lineContract: ChatActivityTerminalLineContract;
  readonly stateTransitions: readonly ChatActivityTerminalStateTransition[];
  readonly queuePolicy: {
    readonly promptText: "queue-next-turn";
    readonly modelTurnSlash: "queue-next-turn";
    readonly unknownSlash: "queue-next-turn";
    readonly commandOnlySlash: "drain-command-after-turn";
    readonly stopCancel: "abort-active-turn";
    readonly emptyInput: "consume";
  };
  readonly recoveryPolicy: {
    readonly failed: typeof ACTIVITY_FAILURE_RECOVERY_COMMANDS;
    readonly interrupted: typeof ACTIVITY_INTERRUPT_RECOVERY_COMMANDS;
    readonly previewCommand: "/retry --json";
    readonly retryCommand: "/retry";
  };
  readonly recoveryCards: readonly ChatActivityRecoveryCard[];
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

export interface ChatActivityTerminalLineContract {
  readonly activityLine: "transient-single-line";
  readonly statusline: "persistent-when-enabled";
  readonly queueChip: "queue=<total>/<next-turn>next/<after-turn>cmd";
  readonly clearBeforeAssistantText: true;
  readonly staleAfterMs: 1500;
  readonly maxWidth: "terminal-columns";
  readonly overflow: "truncate-middle";
}

export interface ChatActivityTerminalStateTransition {
  readonly from: ChatActivityTerminalLoadingStateId | "start";
  readonly to: ChatActivityTerminalLoadingStateId;
  readonly phase: ChatActivityTerminalPhase;
  readonly visible: string;
  readonly statusline: string;
  readonly inputMode: ChatActivityTerminalInputMode;
}

export interface ChatActivityRecoveryCard {
  readonly id: "failed-turn" | "interrupted-turn";
  readonly state: "recovery";
  readonly title: string;
  readonly spinner: "none";
  readonly automaticReplay: false;
  readonly preservesPartialText: boolean;
  readonly primaryCommand: "/retry --json" | "/now --json";
  readonly secondaryCommands: readonly string[];
}

export interface ChatActivityTerminalLoadingState {
  readonly id: ChatActivityTerminalLoadingStateId;
  readonly phases: readonly ChatActivityTerminalPhase[];
  readonly lifecycle: "active" | "settled";
  readonly indicatorState: ChatActivityState;
  readonly busy: boolean;
  readonly spinner: "frames" | "none";
  readonly showElapsed: boolean;
  readonly interruptible: boolean;
  readonly inputMode: ChatActivityTerminalInputMode;
  readonly clearsBeforeStreamingText: boolean;
  readonly queuesNextTurnInput: boolean;
  readonly drainsCommandOnlySlash: boolean;
  readonly canRetry: boolean;
  readonly retry: {
    readonly showAttempt: boolean;
    readonly boundedByMaxRetries: boolean;
    readonly nextAttemptQueued: boolean;
  };
  readonly blocked: {
    readonly needsUserAction: boolean;
    readonly reasonField: "none" | "reason" | "lastError";
  };
  readonly recovery: {
    readonly recoverable: boolean;
    readonly commands: readonly string[];
    readonly previewCommand: "/retry --json" | null;
    readonly modelTurnCommand: "/retry" | null;
  };
  readonly fields: readonly ChatActivityTerminalField[];
  readonly statusline: string;
  readonly guidance: string;
  readonly commands: readonly string[];
}

export interface ChatActiveTurnInputPolicy {
  readonly protocol: "omega-chat-active-turn-input-policy/v0";
  readonly stopCommands: typeof ACTIVITY_STOP_COMMANDS;
  readonly summary: {
    readonly active: string;
    readonly stopCancel: string;
    readonly commandOnlySlash: string;
    readonly queuedInput: string;
    readonly emptyInput: string;
    readonly recoveryCommands: string;
  };
  readonly recoveryCommands: typeof CHAT_ACTIVE_TURN_RECOVERY_COMMANDS;
  readonly stopCancel: {
    readonly commands: typeof ACTIVITY_STOP_COMMANDS;
    readonly behavior: "abort-active-turn";
    readonly queuesCommand: false;
    readonly dispatchesSlash: false;
  };
  readonly queuedInput: {
    readonly promptText: "next-model-turn";
    readonly modelTurnSlash: "next-model-turn";
    readonly unknownSlash: "next-model-turn";
    readonly immediateInspectSlash: "live-inspect";
    readonly commandOnlySlash: "drain-after-active-turn";
    readonly emptyInput: "consume";
  };
  readonly commandOnlySlashDrainsAfterTurn: true;
  readonly promptTextQueuesAfterTurn: true;
  readonly modelTurnSlashQueuesAfterTurn: true;
  readonly unknownSlashQueuesAfterTurn: true;
  readonly examples: readonly ChatActiveTurnInputExample[];
}

export interface ChatActiveTurnInputExample {
  readonly input: string;
  readonly disposition: ChatActiveTurnInputDisposition;
  readonly interrupt: boolean;
  readonly afterTurnCommand: boolean;
  readonly immediateCommand: boolean;
  readonly recoveryCommands?: typeof CHAT_ACTIVE_TURN_RECOVERY_COMMANDS;
  readonly token?: string;
  readonly turnEffect?: ChatCommandTurnEffect;
  readonly notice?: string;
}

export interface ChatActivityRecoveryPolicy {
  readonly protocol: "omega-chat-recovery-next-commands/v0";
  readonly afterFailure: {
    readonly summary: string;
    readonly commands: typeof ACTIVITY_FAILURE_RECOVERY_COMMANDS;
  };
  readonly afterInterrupt: {
    readonly summary: string;
    readonly commands: typeof ACTIVITY_INTERRUPT_RECOVERY_COMMANDS;
  };
  readonly safety: {
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatActivityQueueSummary {
  readonly status: ChatActiveTurnQueueSnapshot["status"];
  readonly activeTurn: boolean;
  readonly queued: number;
  readonly afterTurnCommands: number;
  readonly nextTurnInputs: number;
  readonly loopCommands: number;
  readonly statusChip: string;
  readonly queueChip: string;
  readonly visible: string;
  readonly nextItem: {
    readonly id: number;
    readonly kind: ChatActiveTurnQueueSnapshot["items"][number]["kind"];
    readonly drain: ChatActiveTurnQueueSnapshot["items"][number]["drain"];
    readonly preview: string;
  } | null;
  readonly manage: readonly ["/queue --json", "/queue clear", "/queue remove <id>"];
}

const ACTIVITY_PHASE_LABELS: Record<ChatActivityPhase, string> = {
  waiting: "Queued for model",
  thinking: "Thinking",
  tool: "Running tool",
  composing: "Streaming answer",
  retrying: "Retrying",
  blocked: "Needs action"
};

export function createActivitySlashCommand<Ctx>(
  input: ActivitySlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/activity",
    aliases: ACTIVITY_ALIASES,
    summary: "show loading states, active-turn queue behavior, and interrupt commands",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseActivityArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatActivityArgumentError(line, parsed.args, parsed.json));
        return;
      }
      const receipt = buildChatActivityReceipt(input, slashToken(line) || "/activity");
      writeOut(input.io, formatChatActivityReceipt(receipt, parsed.json, resolveChatColor(input.io)));
    }
  };
}

export function buildChatActivityReceipt(
  input: Omit<ActivitySlashCommandInput, "io" | "json">,
  invokedAs = "/activity"
): ChatActivityReceipt {
  const turn = Math.max(1, input.getTurn() + 1);
  const model = input.getModel();
  const maxAttempts = Math.max(1, input.maxRetries + 1);
  const indicatorEnabled = input.activityIndicatorEnabled ?? (input.isTty && input.rich);
  const queue = input.getQueueSnapshot?.() ?? emptyChatActiveTurnQueueSnapshot();
  const workflow = input.getLastWorkflowReceipt !== undefined
    ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
    : undefined;
  const queueCounts = activityQueueCounts(queue);
  const waiting = describeChatActivity({ phase: "waiting", turn, model, attempt: 1, maxAttempts, ...queueCounts });
  const sampleFrame = renderChatActivityFrame({
    frame: ACTIVITY_FRAME_SEQUENCE[0],
    state: waiting.state,
    label: waiting.label,
    elapsedMs: 0,
    hint: waiting.hint,
    ...(input.terminalColumns !== undefined ? { maxWidth: input.terminalColumns } : {})
  });
  return {
    protocol: ACTIVITY_PROTOCOL,
    command: "/activity",
    aliases: ACTIVITY_ALIASES,
    source: "chat-activity-surface",
    invokedAs,
    generatedAt: new Date().toISOString(),
    terminal: {
      isTty: input.isTty,
      usingReadline: input.usingReadline,
      rich: input.rich,
      ...(input.terminalColumns !== undefined ? { columns: input.terminalColumns } : {})
    },
    indicator: {
      enabled: indicatorEnabled,
      rendering: "transient-single-line",
      frameSequence: ACTIVITY_FRAME_SEQUENCE,
      clearsBeforeStreamingText: true,
      sample: {
        frame: ACTIVITY_FRAME_SEQUENCE[0],
        visibleLine: visibleActivityLine(sampleFrame)
      }
    },
    summary: {
      phases: "waiting -> thinking -> tool -> composing, with retrying or blocked states when needed",
      stateGuide: "terminal states: queued, running, streaming, retrying, blocked, recovery; phases: waiting, thinking, tool, composing",
      activeTurnInput: "During an active turn, safe inspect slash input can run immediately; other command-only slash input drains after the turn, and prompt text/model-backed slash input becomes the next turn.",
      stopCancel: "/stop and /cancel abort the current turn immediately and are not queued.",
      failureRecovery: "After a provider, tool, or interrupted turn failure, preview with /retry --json, inspect /queue --json, replay with /retry, and use /actions for follow-up shortcuts.",
      commandHub: "/now shows the current cockpit, /actions shows after-turn shortcuts, /retry replays the latest user request, and /status shows session detail."
    },
    loadingStates: ACTIVITY_TERMINAL_LOADING_STATES,
    phases: buildActivityPhases({ turn, model, maxAttempts, queue }),
    stateGuide: CHAT_ACTIVITY_STATE_GUIDE,
    terminalUi: buildActivityTerminalUi({
      indicatorEnabled,
      sampleLine: visibleActivityLine(sampleFrame)
    }),
    activeTurnInput: buildActiveTurnInputPolicy(),
    queue,
    queueSummary: buildActivityQueueSummary(queue),
    ...(workflow !== undefined ? { workflow } : {}),
    recovery: buildActivityRecoveryPolicy(),
    next: [
      "/now --json",
      "/actions --json",
      "/status --json",
      "/retry --json",
      "/activity --json",
      "/queue --json",
      "/queue clear",
      "/queue remove <id>",
      "/terminal-setup --json",
      "/statusline on",
      "/commands --effect command-only --json",
      "/retry",
      "/history --json",
      "/last",
      "/rewind 1 --json",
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

function buildActivityQueueSummary(queue: ChatActiveTurnQueueSnapshot): ChatActivityQueueSummary {
  const nextItem = queue.items[0];
  return {
    status: queue.status,
    activeTurn: queue.activeTurn,
    queued: queue.totals.queued,
    afterTurnCommands: queue.totals.afterTurnCommands,
    nextTurnInputs: queue.totals.nextTurnInputs,
    loopCommands: queue.totals.loopCommands,
    statusChip: formatChatActiveTurnQueueStatusChip(queue),
    queueChip: formatChatActiveTurnQueueChip(queue),
    visible: formatActivityQueueVisible(queue),
    nextItem: nextItem === undefined ? null : {
      id: nextItem.id,
      kind: nextItem.kind,
      drain: nextItem.drain,
      preview: nextItem.preview
    },
    manage: ["/queue --json", "/queue clear", "/queue remove <id>"]
  };
}

function formatActivityQueueVisible(queue: ChatActiveTurnQueueSnapshot): string {
  const active = queue.activeTurn ? "active turn live" : "no active turn";
  return `${active}; ${queue.totals.queued} local item${queue.totals.queued === 1 ? "" : "s"} (${queue.totals.nextTurnInputs} next-turn, ${queue.totals.afterTurnCommands} after-turn command${queue.totals.afterTurnCommands === 1 ? "" : "s"})`;
}

function buildActivityPhases(input: {
  readonly turn: number;
  readonly model: string;
  readonly maxAttempts: number;
  readonly queue: ChatActiveTurnQueueSnapshot;
}): readonly ChatActivityPhaseView[] {
  const queueCounts = activityQueueCounts(input.queue);
  const descriptors: Array<{ readonly phase: ChatActivityPhase; readonly descriptor: ChatActivityDescriptor }> = [
    {
      phase: "waiting",
      descriptor: describeChatActivity({ phase: "waiting", turn: input.turn, model: input.model, attempt: 1, maxAttempts: input.maxAttempts, ...queueCounts })
    },
    {
      phase: "thinking",
      descriptor: describeChatActivity({ phase: "thinking", turn: input.turn, model: input.model, attempt: 1, maxAttempts: input.maxAttempts, ...queueCounts })
    },
    {
      phase: "tool",
      descriptor: describeChatActivity({ phase: "tool", turn: input.turn, model: input.model, toolName: "tool", toolIndex: 1, ...queueCounts })
    },
    {
      phase: "composing",
      descriptor: describeChatActivity({ phase: "composing", turn: input.turn, model: input.model, toolCount: 1, ...queueCounts })
    },
    {
      phase: "retrying",
      descriptor: describeChatActivity({ phase: "retrying", turn: input.turn, model: input.model, attempt: 2, maxAttempts: input.maxAttempts, detail: "provider retry", ...queueCounts })
    },
    {
      phase: "blocked",
      descriptor: describeChatActivity({ phase: "blocked", turn: input.turn, model: input.model, detail: "waiting for operator action", ...queueCounts })
    }
  ];
  return descriptors.map(({ phase, descriptor }) => ({
    phase,
    state: descriptor.state,
    phaseLabel: ACTIVITY_PHASE_LABELS[phase],
    label: descriptor.label,
    hint: descriptor.hint
  }));
}

function buildActivityTerminalUi(input: {
  readonly indicatorEnabled: boolean;
  readonly sampleLine: string;
}): ChatActivityTerminalUi {
  return {
    protocol: ACTIVITY_TERMINAL_UI_PROTOCOL,
    command: "/activity --json",
    aliases: ACTIVITY_ALIASES,
    loadingStates: ACTIVITY_TERMINAL_LOADING_STATES,
    defaultState: "queued",
    render: {
      indicatorEnabled: input.indicatorEnabled,
      rendering: "transient-single-line",
      spinnerFrames: ACTIVITY_FRAME_SEQUENCE,
      showElapsed: true,
      statuslineSafe: true,
      clearsBeforeStreamingText: true,
      clearBeforeAssistantText: true,
      sampleLine: input.sampleLine
    },
    fields: [
      "state",
      "phase",
      "label",
      "hint",
      "elapsedMs",
      "turn",
      "model",
      "attempt",
      "maxAttempts",
      "toolName",
      "toolIndex",
      "toolCount",
      "reason",
      "lastError",
      "partialText",
      "commands",
      "inputMode"
    ],
    states: buildActivityTerminalLoadingStates(),
    lineContract: {
      activityLine: "transient-single-line",
      statusline: "persistent-when-enabled",
      queueChip: "queue=<total>/<next-turn>next/<after-turn>cmd",
      clearBeforeAssistantText: true,
      staleAfterMs: 1500,
      maxWidth: "terminal-columns",
      overflow: "truncate-middle"
    },
    stateTransitions: buildActivityTerminalStateTransitions(),
    queuePolicy: {
      promptText: "queue-next-turn",
      modelTurnSlash: "queue-next-turn",
      unknownSlash: "queue-next-turn",
      commandOnlySlash: "drain-command-after-turn",
      stopCancel: "abort-active-turn",
      emptyInput: "consume"
    },
    recoveryPolicy: {
      failed: ACTIVITY_FAILURE_RECOVERY_COMMANDS,
      interrupted: ACTIVITY_INTERRUPT_RECOVERY_COMMANDS,
      previewCommand: "/retry --json",
      retryCommand: "/retry"
    },
    recoveryCards: buildActivityRecoveryCards(),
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

function buildActivityTerminalLoadingStates(): readonly ChatActivityTerminalLoadingState[] {
  return [
    {
      id: "queued",
      phases: ["waiting"],
      lifecycle: "active",
      indicatorState: "queued",
      busy: true,
      spinner: "frames",
      showElapsed: true,
      interruptible: true,
      inputMode: "queue-next-turn",
      clearsBeforeStreamingText: false,
      queuesNextTurnInput: true,
      drainsCommandOnlySlash: true,
      canRetry: false,
      retry: {
        showAttempt: true,
        boundedByMaxRetries: true,
        nextAttemptQueued: false
      },
      blocked: {
        needsUserAction: false,
        reasonField: "none"
      },
      recovery: {
        recoverable: false,
        commands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
        previewCommand: null,
        modelTurnCommand: null
      },
      fields: ["state", "phase", "turn", "model", "attempt", "maxAttempts", "elapsedMs", "commands", "inputMode"],
      statusline: "queued: waiting for first model event",
      guidance: "Render the spinner and first-response hint; prompts entered now queue as the next turn, while /actions or /status drain after this turn.",
      commands: ACTIVITY_ACTIVE_TURN_COMMANDS
    },
    {
      id: "running",
      phases: ["thinking", "tool"],
      lifecycle: "active",
      indicatorState: "running",
      busy: true,
      spinner: "frames",
      showElapsed: true,
      interruptible: true,
      inputMode: "queue-next-turn",
      clearsBeforeStreamingText: false,
      queuesNextTurnInput: true,
      drainsCommandOnlySlash: true,
      canRetry: false,
      retry: {
        showAttempt: true,
        boundedByMaxRetries: true,
        nextAttemptQueued: false
      },
      blocked: {
        needsUserAction: false,
        reasonField: "none"
      },
      recovery: {
        recoverable: false,
        commands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
        previewCommand: null,
        modelTurnCommand: null
      },
      fields: ["state", "phase", "turn", "model", "attempt", "maxAttempts", "toolName", "toolIndex", "elapsedMs", "commands", "inputMode"],
      statusline: "running: model or tool work is active",
      guidance: "Keep the transient line visible for thinking and tool calls; /now and /status inspect, and command-only slash input drains after the turn settles.",
      commands: [...ACTIVITY_ACTIVE_INSPECT_COMMANDS, "/tools --json", ...ACTIVITY_STOP_COMMANDS]
    },
    {
      id: "streaming",
      phases: ["composing"],
      lifecycle: "active",
      indicatorState: "streaming",
      busy: true,
      spinner: "frames",
      showElapsed: true,
      interruptible: true,
      inputMode: "queue-next-turn",
      clearsBeforeStreamingText: true,
      queuesNextTurnInput: true,
      drainsCommandOnlySlash: true,
      canRetry: false,
      retry: {
        showAttempt: false,
        boundedByMaxRetries: true,
        nextAttemptQueued: false
      },
      blocked: {
        needsUserAction: false,
        reasonField: "none"
      },
      recovery: {
        recoverable: false,
        commands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
        previewCommand: null,
        modelTurnCommand: null
      },
      fields: ["state", "phase", "turn", "model", "toolCount", "partialText", "elapsedMs", "commands", "inputMode"],
      statusline: "streaming: assistant text is printing",
      guidance: "Clear the activity line before assistant text, append only any missing suffix at final render, and route follow-up shortcuts through /actions.",
      commands: [...ACTIVITY_ACTIVE_INSPECT_COMMANDS, "/last", ...ACTIVITY_STOP_COMMANDS]
    },
    {
      id: "retrying",
      phases: ["retrying"],
      lifecycle: "active",
      indicatorState: "retrying",
      busy: true,
      spinner: "frames",
      showElapsed: true,
      interruptible: true,
      inputMode: "queue-next-turn",
      clearsBeforeStreamingText: false,
      queuesNextTurnInput: true,
      drainsCommandOnlySlash: true,
      canRetry: false,
      retry: {
        showAttempt: true,
        boundedByMaxRetries: true,
        nextAttemptQueued: true
      },
      blocked: {
        needsUserAction: false,
        reasonField: "reason"
      },
      recovery: {
        recoverable: false,
        commands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
        previewCommand: null,
        modelTurnCommand: null
      },
      fields: ["state", "phase", "turn", "attempt", "maxAttempts", "reason", "elapsedMs", "commands", "inputMode"],
      statusline: "retrying: next provider/tool attempt is queued",
      guidance: "Show attempt/maxAttempts and compact provider or tool error detail; /status and /now inspect, while /stop or /cancel aborts the whole turn.",
      commands: [...ACTIVITY_ACTIVE_INSPECT_COMMANDS, "/retry --json", ...ACTIVITY_STOP_COMMANDS]
    },
    {
      id: "blocked",
      phases: ["blocked"],
      lifecycle: "active",
      indicatorState: "blocked",
      busy: false,
      spinner: "none",
      showElapsed: true,
      interruptible: true,
      inputMode: "accept-command",
      clearsBeforeStreamingText: false,
      queuesNextTurnInput: false,
      drainsCommandOnlySlash: false,
      canRetry: false,
      retry: {
        showAttempt: false,
        boundedByMaxRetries: false,
        nextAttemptQueued: false
      },
      blocked: {
        needsUserAction: true,
        reasonField: "reason"
      },
      recovery: {
        recoverable: false,
        commands: [...ACTIVITY_ACTIVE_INSPECT_COMMANDS, ...ACTIVITY_STOP_COMMANDS],
        previewCommand: null,
        modelTurnCommand: null
      },
      fields: ["state", "phase", "turn", "model", "reason", "elapsedMs", "commands", "inputMode"],
      statusline: "blocked: operator action is needed",
      guidance: "Stop spinning, keep the blocked line visible, and offer /now, /status, /actions, or interrupt commands instead of implying progress.",
      commands: ACTIVITY_ACTIVE_TURN_COMMANDS
    },
    {
      id: "recovery",
      phases: ["failed", "interrupted"],
      lifecycle: "settled",
      indicatorState: "blocked",
      busy: false,
      spinner: "none",
      showElapsed: false,
      interruptible: false,
      inputMode: "accept-command",
      clearsBeforeStreamingText: false,
      queuesNextTurnInput: false,
      drainsCommandOnlySlash: false,
      canRetry: true,
      retry: {
        showAttempt: false,
        boundedByMaxRetries: true,
        nextAttemptQueued: false
      },
      blocked: {
        needsUserAction: true,
        reasonField: "lastError"
      },
      recovery: {
        recoverable: true,
        commands: ACTIVITY_FAILURE_RECOVERY_COMMANDS,
        previewCommand: "/retry --json",
        modelTurnCommand: "/retry"
      },
      fields: ["state", "phase", "turn", "lastError", "partialText", "commands", "inputMode"],
      statusline: "recovery: failed or interrupted turn",
      guidance: "Do not show a spinner; present /retry --json before model-turn /retry, with /queue --json, /now, /status, and /actions as recovery context.",
      commands: ACTIVITY_FAILURE_RECOVERY_COMMANDS
    }
  ];
}

function buildActivityTerminalStateTransitions(): readonly ChatActivityTerminalStateTransition[] {
  return [
    {
      from: "start",
      to: "queued",
      phase: "waiting",
      visible: "show spinner immediately after request acceptance",
      statusline: "queued: waiting for first model event",
      inputMode: "queue-next-turn"
    },
    {
      from: "queued",
      to: "running",
      phase: "thinking",
      visible: "keep one live line while the model is thinking",
      statusline: "running: model work is active",
      inputMode: "queue-next-turn"
    },
    {
      from: "running",
      to: "running",
      phase: "tool",
      visible: "replace thinking text with the active tool name and index",
      statusline: "running: tool work is active",
      inputMode: "queue-next-turn"
    },
    {
      from: "running",
      to: "streaming",
      phase: "composing",
      visible: "clear the activity line before assistant text prints",
      statusline: "streaming: assistant text is printing",
      inputMode: "queue-next-turn"
    },
    {
      from: "running",
      to: "retrying",
      phase: "retrying",
      visible: "show bounded retry attempt and compact error reason",
      statusline: "retrying: next provider/tool attempt is queued",
      inputMode: "queue-next-turn"
    },
    {
      from: "running",
      to: "blocked",
      phase: "blocked",
      visible: "stop the spinner and keep the action-needed reason visible",
      statusline: "blocked: operator action is needed",
      inputMode: "accept-command"
    },
    {
      from: "streaming",
      to: "recovery",
      phase: "failed",
      visible: "render a failed-turn recovery card with retry preview first",
      statusline: "recovery: failed turn",
      inputMode: "accept-command"
    },
    {
      from: "running",
      to: "recovery",
      phase: "interrupted",
      visible: "render a stopped-turn recovery card and preserve partial text",
      statusline: "recovery: interrupted turn",
      inputMode: "accept-command"
    }
  ];
}

function buildActivityRecoveryCards(): readonly ChatActivityRecoveryCard[] {
  return [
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
  ];
}

function buildActiveTurnInputPolicy(): ChatActiveTurnInputPolicy {
  const records = commandPaletteRecords();
  const examples = [
    "/stop",
    "write the tests next",
    "/status --json",
    "/actions --json",
    "/review src/chat",
    "/unknown"
  ].map((line): ChatActiveTurnInputExample => {
    const decision = resolveActiveTurnInputLine(line, records, {
      stopCommands: new Set(ACTIVITY_STOP_COMMANDS),
      immediateInspectCommands: true
    });
    return {
      input: line,
      disposition: decision.disposition,
      interrupt: decision.interrupt,
      afterTurnCommand: decision.afterTurnCommand === true,
      immediateCommand: decision.immediateCommand === true,
      ...(decision.recoveryCommands !== undefined ? { recoveryCommands: decision.recoveryCommands } : {}),
      ...(decision.token !== undefined ? { token: decision.token } : {}),
      ...(decision.turnEffect !== undefined ? { turnEffect: decision.turnEffect } : {}),
      ...(decision.notice !== undefined ? { notice: decision.notice } : {})
    };
  });
  return {
    protocol: "omega-chat-active-turn-input-policy/v0",
    stopCommands: ACTIVITY_STOP_COMMANDS,
    summary: {
      active: "input entered while a model turn is active is classified before it reaches the model",
      stopCancel: "/stop and /cancel abort the active turn and are consumed",
      commandOnlySlash: "safe inspect slash input such as /status, /now, /activity, and /queue can run during the active turn; other command-only slash input such as /actions drains after the turn settles",
      queuedInput: "prompt text, model-turn slash input, and unknown slash input stay queued locally as the next turn; inspect or clear them with /queue",
      emptyInput: "blank active-turn input is consumed with no effect",
      recoveryCommands: "deterministic active-turn recovery commands are shown with every queued or interrupted input; live inspect stays command-only and has no model turn side effects"
    },
    recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
    stopCancel: {
      commands: ACTIVITY_STOP_COMMANDS,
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
    unknownSlashQueuesAfterTurn: true,
    examples
  };
}

function activityQueueCounts(queue: ChatActiveTurnQueueSnapshot): {
  readonly queuedInputs: number;
  readonly queuedCommands: number;
} {
  return {
    queuedInputs: queue.totals.nextTurnInputs,
    queuedCommands: queue.totals.afterTurnCommands + queue.totals.loopCommands
  };
}

function buildActivityRecoveryPolicy(): ChatActivityRecoveryPolicy {
  return {
    protocol: "omega-chat-recovery-next-commands/v0",
    afterFailure: {
      summary: "/retry queues the latest user request again after provider or tool errors; /retry --json previews first, /queue --json checks queued follow-ups, /status and /now inspect, and /actions shows shortcuts.",
      commands: ACTIVITY_FAILURE_RECOVERY_COMMANDS
    },
    afterInterrupt: {
      summary: "After /stop or /cancel, the partial transcript is preserved; use /now, /status, and /queue --json before revising the prompt or retrying.",
      commands: ACTIVITY_INTERRUPT_RECOVERY_COMMANDS
    },
    safety: {
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

export function formatChatActivityReceipt(receipt: ChatActivityReceipt, json: boolean, color = false): string {
  if (json) {
    return `${JSON.stringify({ activity: receipt })}\n`;
  }
  const s = chatStyle(color);
  const width = 60;
  const phases = receipt.phases.map((phase) =>
    `    ${phase.state.padEnd(9)} ${phase.phase.padEnd(9)} ${phase.phaseLabel.padEnd(16)} ${phase.label} | ${phase.hint}`
  );
  const stateGuide = receipt.stateGuide.map((state) =>
    `    ${state.state.padEnd(11)} ${state.lifecycle.padEnd(7)} ${state.indicatorState.padEnd(9)} ${state.terminal} | ${state.userHint} | ui=${state.terminalState} spinner=${state.spinner} input=${state.inputMode} primary=${state.primaryCommand}`
  );
  const terminalStates = receipt.terminalUi.states.map((state) =>
    `    ${state.id.padEnd(9)} ${state.lifecycle.padEnd(7)} busy=${state.busy ? "yes" : "no"} spinner=${state.spinner.padEnd(6)} input=${state.inputMode.padEnd(24)} fields=${state.fields.join(",")} | ${state.guidance}`
  );
  const transitions = receipt.terminalUi.stateTransitions.map((transition) =>
    `    ${transition.from.padEnd(9)} -> ${transition.to.padEnd(9)} ${transition.phase.padEnd(11)} ${transition.statusline} | ${transition.visible} | input=${transition.inputMode}`
  );
  const recoveryCards = receipt.terminalUi.recoveryCards.map((card) =>
    `    ${card.id.padEnd(16)} ${card.title} | primary=${card.primaryCommand} | secondary=${card.secondaryCommands.join(" | ")} | replay=${card.automaticReplay ? "auto" : "manual"}`
  );
  const examples = receipt.activeTurnInput.examples.map((example) =>
    `    ${example.input.padEnd(22)} ${example.disposition}${example.interrupt ? " interrupt" : ""}${example.immediateCommand ? " live-inspect" : ""}${example.afterTurnCommand ? " after-turn-command" : ""} - ${example.notice ?? "no notice"}`
  );
  const nextQueueItem = receipt.queueSummary.nextItem === null
    ? "next=none"
    : `next=#${receipt.queueSummary.nextItem.id} ${receipt.queueSummary.nextItem.kind}/${receipt.queueSummary.nextItem.drain} ${receipt.queueSummary.nextItem.preview}`;
  return [
    "",
    `  ${sectionRule("activity", width, s)}`,
    `    indicator ${receipt.indicator.enabled ? "enabled" : "disabled"} | ${receipt.indicator.rendering} | clears before streamed text`,
    `    terminal  tty=${receipt.terminal.isTty ? "yes" : "no"} readline=${receipt.terminal.usingReadline ? "yes" : "no"} rich=${receipt.terminal.rich ? "yes" : "no"}`,
    `    sample    ${receipt.indicator.sample.visibleLine}`,
    `    summary   ${receipt.summary.phases}`,
    `    commands  ${receipt.summary.commandHub}`,
    ...(receipt.workflow !== undefined ? [`    workflow  ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    states    ${receipt.loadingStates.join(" -> ")}`,
    `    ${s.muted("phases:")}`,
    ...phases,
    `    ${s.muted("state hints:")}`,
    ...stateGuide,
    `    ${s.muted("terminal ui:")}`,
    `    render    ${receipt.terminalUi.render.rendering} | elapsed=yes | statusline-safe=yes | clear-before-text=yes`,
    `    line      activity=${receipt.terminalUi.lineContract.activityLine} | statusline=${receipt.terminalUi.lineContract.statusline} | chip=${receipt.terminalUi.lineContract.queueChip} | stale=${receipt.terminalUi.lineContract.staleAfterMs}ms | overflow=${receipt.terminalUi.lineContract.overflow}`,
    ...terminalStates,
    `    ${s.muted("transitions:")}`,
    ...transitions,
    `    ${s.muted("recovery cards:")}`,
    ...recoveryCards,
    `    ${s.muted("active turn input:")}`,
    `    queue     ${receipt.queueSummary.statusChip} ${receipt.queueSummary.queueChip} active=${receipt.queueSummary.activeTurn ? "yes" : "no"} ${receipt.queueSummary.visible}`,
    `    queued    ${nextQueueItem}`,
    `    manage    ${receipt.queueSummary.manage.join(" | ")}`,
    `    queues    ${receipt.activeTurnInput.summary.queuedInput}`,
    `    commands  ${receipt.activeTurnInput.summary.commandOnlySlash}`,
    `    stops     ${receipt.activeTurnInput.stopCommands.join(" | ")} - ${receipt.activeTurnInput.summary.stopCancel}`,
    `    recovery  ${receipt.activeTurnInput.recoveryCommands.join(" | ")}`,
    ...examples,
    `    ${s.muted("recovery after failure:")}`,
    `    failed    ${receipt.recovery.afterFailure.summary}`,
    `    stopped   ${receipt.recovery.afterInterrupt.summary}`,
    `    next      ${receipt.recovery.afterFailure.commands.join(" | ")}`,
    `    next      ${receipt.next.join("  ->  ")}`,
    `    ${s.muted("receipt  no model turn | no shell | no network | no writes | no secret reads")}`,
    ""
  ].join("\n");
}

function parseActivityArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return { ok: false, json, args: args.join(" ") };
}

function formatActivityArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: slashToken(line) || "/activity",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/activity", "/activity --json", "/loading --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /activity only accepts --json.",
    `  Extra arguments: ${args}`,
    "  Try: /activity --json",
    "  Search: /help activity",
    ""
  ].join("\n");
}

function visibleActivityLine(frame: string): string {
  return frame.replace(/^\r/u, "").replace(/\u001b\[K$/u, "");
}
