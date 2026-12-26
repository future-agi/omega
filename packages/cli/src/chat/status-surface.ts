import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  formatSessionStatus,
  type ChatSessionStatus
} from "./status-formatters.js";
import {
  CHAT_SETUP_LOGIN_COMMAND,
  CHAT_SETUP_NEXT_COMMAND,
  CHAT_SETUP_SMOKE_COMMAND,
  CHAT_SETUP_STATUS_COMMAND,
  CHAT_SETUP_TERMINAL_SETUP_COMMAND
} from "./setup-wizard.js";
import type { ChatActiveTurnQueueSnapshot } from "./active-turn-command-queue.js";
import {
  emptyChatActiveTurnQueueSnapshot,
  formatChatActiveTurnQueueChip,
  formatChatActiveTurnQueueStatusChip
} from "./active-turn-command-queue.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary,
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { CHAT_LIVE_TERMINAL_TERMINAL_STATES } from "./live-terminal-ux.js";
import { CHAT_FAILURE_RECOVERY_COMMANDS } from "./retry-surface.js";
import type { ChatCommandIo } from "./types.js"; import { statusForPerson } from "./plain-status-words.js";
import { writeOut } from "./utils.js";

export interface StatusSlashCommandInput {
  readonly io: ChatCommandIo; /** Whether a person reads the answer; a script and `/verbose` get every row. */ readonly person?: () => boolean;
  readonly json: boolean;
  /** Compact high-signal human summary for interactive TUI terminals (keeps `/status --json` complete). */
  readonly compact?: boolean;
  readonly buildStatus: () => ChatSessionStatus;
  readonly getQueueSnapshot?: () => ChatActiveTurnQueueSnapshot;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createStatusSlashCommand<Ctx>(input: StatusSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/status",
    summary: "model, level, folder, cost and running work of this chat",
    source: "builtin",
    match: (line) => slashToken(line) === "/status",
    run: (line) => {
      const parsed = parseJsonOnlyStatusArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatStatusArgumentError(line, parsed.args, parsed.json));
        return;
      }
      writeOut(input.io, !parsed.json && input.person?.() === true ? statusForPerson(input.buildStatus()) : formatStatusSurface(
        input.buildStatus(),
        parsed.json,
        line,
        input.getQueueSnapshot?.() ?? emptyChatActiveTurnQueueSnapshot(),
        input.getLastWorkflowReceipt?.(),
        input.compact === true ? { compact: true } : undefined
      ));
    }
  };
}

export interface ChatStatusCockpitReceipt {
  readonly protocol: "omega-chat-status-cockpit/v0";
  readonly command: "/status";
  readonly sourceCommand: string;
  readonly summary: string;
  readonly operatorLiveSummary: ChatStatusOperatorLiveSummary;
  readonly workflow: ChatWorkflowCockpitSummary;
  readonly liveTerminal: {
    readonly state: "idle-snapshot" | "active-turn-snapshot";
    readonly detail: string;
    readonly loadingStates: typeof CHAT_LIVE_TERMINAL_TERMINAL_STATES;
    readonly statusline: "on" | "off";
    readonly theme: ChatSessionStatus["operator"]["theme"];
    readonly keymap: ChatSessionStatus["operator"]["keymap"];
    readonly vimMode: boolean;
    readonly rawMode: boolean;
    readonly verboseMode: boolean;
    readonly inspect: readonly string[];
  };
  readonly setupAuth: {
    readonly posture: "provider-selected" | "needs-provider";
    readonly provider: string;
    readonly model: string;
    readonly credentialState: "not-inspected";
    readonly detail: string;
    readonly commands: readonly string[];
  };
  readonly queue: {
    readonly status: ChatActiveTurnQueueSnapshot["status"];
    readonly activeTurnLive: boolean;
    readonly statusChip: string;
    readonly queueChip: string;
    readonly totals: ChatActiveTurnQueueSnapshot["totals"];
    readonly activeTurn: "command-only-slash-drains-after-turn";
    readonly promptText: "queues-next-model-turn";
    readonly modelTurnSlash: "queues-next-model-turn";
    readonly unknownSlash: "queues-next-model-turn";
    readonly stopCancel: "abort-active-turn";
    readonly commands: readonly string[];
    readonly inspect: ChatActiveTurnQueueSnapshot["inspect"];
    readonly nextItem: {
      readonly id: number;
      readonly kind: ChatActiveTurnQueueSnapshot["items"][number]["kind"];
      readonly drain: ChatActiveTurnQueueSnapshot["items"][number]["drain"];
      readonly preview: string;
    } | null;
  };
  readonly next: {
    readonly now: readonly string[];
    readonly setupAuth: readonly string[];
    readonly recovery: typeof CHAT_FAILURE_RECOVERY_COMMANDS;
  };
  readonly operatorHints: {
    readonly loading: string;
    readonly queue: string;
    readonly recovery: string;
    readonly commands: readonly string[];
    readonly boundary: string;
  };
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly credentialStoreInspected: false;
  };
}

export interface ChatStatusOperatorLiveSummary {
  readonly state: "idle-snapshot" | "active-turn-snapshot";
  readonly activeTurn: {
    readonly visible: boolean;
    readonly command: "/activity --json";
    readonly statusline: "on" | "off";
  };
  readonly queue: {
    readonly status: ChatActiveTurnQueueSnapshot["status"];
    readonly command: "/queue --json";
    readonly statusChip: string;
    readonly queueChip: string;
    readonly totals: ChatActiveTurnQueueSnapshot["totals"];
    readonly nextItem: string | null;
  };
  readonly recovery: {
    readonly preview: "/retry --json";
    readonly run: "/retry";
    readonly stop: readonly ["/stop", "/cancel"];
    readonly inspect: readonly ["/activity --json", "/now --json"];
  };
  readonly nextCommand: "/now --json";
  readonly noSideEffects: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly localChatLayerOnly: true;
    readonly credentialStoreInspected: false;
    readonly backendDelivery: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export function formatStatusSurface(
  status: ChatSessionStatus,
  json: boolean,
  sourceCommand = "/status",
  queueSnapshot: ChatActiveTurnQueueSnapshot = emptyChatActiveTurnQueueSnapshot(),
  workflowReceipt?: ChatWorkflowTurnReceipt,
  options?: { readonly compact?: boolean }
): string {
  const cockpit = buildStatusCockpitReceipt(status, sourceCommand, queueSnapshot, workflowReceipt);
  if (!json && options?.compact === true) {
    return formatSessionStatus(status, false, { compact: true });
  }
  const base = formatSessionStatus(status, json);
  if (json) {
    return appendStatusCockpitJson(base, cockpit);
  }
  return appendStatusCockpitHuman(base, cockpit);
}

export function buildStatusCockpitReceipt(
  status: ChatSessionStatus,
  sourceCommand = "/status",
  queueSnapshot: ChatActiveTurnQueueSnapshot = emptyChatActiveTurnQueueSnapshot(),
  workflowReceipt?: ChatWorkflowTurnReceipt
): ChatStatusCockpitReceipt {
  const providerSelected = status.provider.trim().length > 0;
  const liveTerminalState = queueSnapshot.activeTurn ? "active-turn-snapshot" : "idle-snapshot";
  const nextItem = queueSnapshot.items[0];
  return {
    protocol: "omega-chat-status-cockpit/v0",
    command: "/status",
    sourceCommand: sourceCommand.trim() || "/status",
    summary: "daily-driver local cockpit assembled only from current /status input",
    operatorLiveSummary: buildStatusOperatorLiveSummary(status, queueSnapshot),
    workflow: buildWorkflowCockpitSummary(workflowReceipt),
    liveTerminal: {
      state: liveTerminalState,
      detail: queueSnapshot.activeTurn
        ? "/status is showing an active-turn queue snapshot; use /activity --json for phase, spinner, and recovery detail"
        : "/status is a between-turn snapshot; use /activity --json for active phase and queue detail",
      loadingStates: CHAT_LIVE_TERMINAL_TERMINAL_STATES,
      statusline: status.operator.statusline ? "on" : "off",
      theme: status.operator.theme,
      keymap: status.operator.keymap,
      vimMode: status.operator.vimMode,
      rawMode: status.operator.rawMode,
      verboseMode: status.operator.verboseMode,
      inspect: ["/activity --json", "/now --json", CHAT_SETUP_TERMINAL_SETUP_COMMAND, "/statusline --json"]
    },
    setupAuth: {
      posture: providerSelected ? "provider-selected" : "needs-provider",
      provider: status.provider,
      model: status.model,
      credentialState: "not-inspected",
      detail: providerSelected
        ? "provider/model are selected; /status does not read credential stores or run live auth checks"
        : "no provider is selected in the current status snapshot",
      commands: [CHAT_SETUP_STATUS_COMMAND, CHAT_SETUP_NEXT_COMMAND, CHAT_SETUP_LOGIN_COMMAND, CHAT_SETUP_SMOKE_COMMAND]
    },
    queue: {
      status: queueSnapshot.status,
      activeTurnLive: queueSnapshot.activeTurn,
      statusChip: formatChatActiveTurnQueueStatusChip(queueSnapshot),
      queueChip: formatChatActiveTurnQueueChip(queueSnapshot),
      totals: queueSnapshot.totals,
      activeTurn: "command-only-slash-drains-after-turn",
      promptText: "queues-next-model-turn",
      modelTurnSlash: "queues-next-model-turn",
      unknownSlash: "queues-next-model-turn",
      stopCancel: "abort-active-turn",
      commands: ["/queue --json", "/queue clear", "/queue remove <id>", "/activity --json", "/actions --json", "/stop", "/cancel"],
      inspect: queueSnapshot.inspect,
      nextItem: nextItem === undefined ? null : {
        id: nextItem.id,
        kind: nextItem.kind,
        drain: nextItem.drain,
        preview: nextItem.preview
      }
    },
    next: {
      now: ["/now --json", "/activity --json", "/actions --json"],
      setupAuth: [CHAT_SETUP_NEXT_COMMAND, CHAT_SETUP_LOGIN_COMMAND, CHAT_SETUP_SMOKE_COMMAND],
      recovery: CHAT_FAILURE_RECOVERY_COMMANDS
    },
    operatorHints: buildStatusOperatorHints(status, queueSnapshot),
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      credentialStoreInspected: false
    }
  };
}

function appendStatusCockpitJson(base: string, cockpit: ChatStatusCockpitReceipt): string {
  const parsed = JSON.parse(base) as { readonly status?: unknown };
  const status = parsed.status;
  if (status !== undefined && typeof status === "object" && !Array.isArray(status)) {
    return `${JSON.stringify({
      ...parsed,
      status: {
        ...(status as Record<string, unknown>),
        cockpit
      }
    })}\n`;
  }
  return `${JSON.stringify({ status: { cockpit } })}\n`;
}

function appendStatusCockpitHuman(base: string, cockpit: ChatStatusCockpitReceipt): string {
  const withoutTrailingWhitespace = base.replace(/\s+$/, "");
  const setupAuthDetail = cockpit.setupAuth.posture === "provider-selected"
    ? `provider ${cockpit.setupAuth.provider} selected`
    : "provider not selected";
  const queueTotals = cockpit.queue.totals;
  const queueNextItem = cockpit.queue.nextItem === null
    ? "next=none"
    : `next=#${cockpit.queue.nextItem.id} ${cockpit.queue.nextItem.kind}/${cockpit.queue.nextItem.drain} ${cockpit.queue.nextItem.preview}`;
  const live = cockpit.operatorLiveSummary;
  return [
    withoutTrailingWhitespace,
    "  cockpit:",
    `    live       : state=${live.state} active=${live.activeTurn.visible ? "yes" : "no"} next=${live.nextCommand} | ${live.queue.statusChip} ${live.queue.queueChip} | queue=${live.queue.status} total=${live.queue.totals.queued} | recovery=${live.recovery.preview} then ${live.recovery.run} | no side effects`,
    `    terminal   : ${cockpit.liveTerminal.state} | loading ${cockpit.operatorHints.loading} | statusline ${cockpit.liveTerminal.statusline} | theme ${cockpit.liveTerminal.theme} | keymap ${cockpit.liveTerminal.keymap}`,
    `    workflow   : ${formatWorkflowCockpitSummary(cockpit.workflow)}`,
    `    queue      : ${cockpit.queue.statusChip} ${cockpit.queue.queueChip} ${cockpit.queue.status} active=${cockpit.queue.activeTurnLive ? "yes" : "no"} | queued=${queueTotals.queued} command-only=${queueTotals.afterTurnCommands} next-turn=${queueTotals.nextTurnInputs} loop=${queueTotals.loopCommands} | ${queueNextItem}`,
    `    recovery   : ${cockpit.operatorHints.recovery}`,
    `    setup/auth : ${setupAuthDetail} | credentials ${cockpit.setupAuth.credentialState} | no live auth check | ${cockpit.setupAuth.commands.join(" | ")}`,
    `    hints      : ${cockpit.operatorHints.commands.join(" | ")}`,
    `    inspect    : ${[...new Set([...cockpit.liveTerminal.inspect, ...cockpit.queue.commands])].join(" | ")}`,
    `    boundary   : ${cockpit.operatorHints.boundary}`,
    ""
  ].join("\n");
}

function buildStatusOperatorLiveSummary(
  status: ChatSessionStatus,
  queueSnapshot: ChatActiveTurnQueueSnapshot
): ChatStatusCockpitReceipt["operatorLiveSummary"] {
  const nextItem = queueSnapshot.items[0];
  const statusChip = formatChatActiveTurnQueueStatusChip(queueSnapshot);
  const queueChip = formatChatActiveTurnQueueChip(queueSnapshot);
  return {
    state: queueSnapshot.activeTurn ? "active-turn-snapshot" : "idle-snapshot",
    activeTurn: {
      visible: queueSnapshot.activeTurn,
      command: "/activity --json",
      statusline: status.operator.statusline ? "on" : "off"
    },
    queue: {
      status: queueSnapshot.status,
      command: "/queue --json",
      statusChip,
      queueChip,
      totals: queueSnapshot.totals,
      nextItem: nextItem === undefined ? null : `#${nextItem.id} ${nextItem.kind}/${nextItem.drain} ${nextItem.preview}`
    },
    recovery: {
      preview: "/retry --json",
      run: "/retry",
      stop: ["/stop", "/cancel"],
      inspect: ["/activity --json", "/now --json"]
    },
    nextCommand: "/now --json",
    noSideEffects: {
      receiptOnly: true,
      commandOnly: true,
      localChatLayerOnly: true,
      credentialStoreInspected: false,
      backendDelivery: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildStatusOperatorHints(
  status: ChatSessionStatus,
  queueSnapshot: ChatActiveTurnQueueSnapshot
): ChatStatusCockpitReceipt["operatorHints"] {
  const totals = queueSnapshot.totals;
  const queueStatus = queueSnapshot.activeTurn ? "active turn visible" : "between turns";
  const statusChip = formatChatActiveTurnQueueStatusChip(queueSnapshot);
  const queueChip = formatChatActiveTurnQueueChip(queueSnapshot);
  return {
    loading: CHAT_LIVE_TERMINAL_TERMINAL_STATES.join(" -> "),
    queue: `${statusChip} ${queueChip}; ${queueStatus}; total=${totals.queued} next=${totals.nextTurnInputs} command-only=${totals.afterTurnCommands} loop=${totals.loopCommands}`,
    recovery: [
      "preview /retry --json",
      "run /retry",
      "stop /stop | /cancel",
      "inspect /activity --json | /now --json"
    ].join(" | "),
    commands: [
      "/now --json",
      "/activity --json",
      "/queue --json",
      "/actions --json",
      status.provider.trim().length > 0 ? CHAT_SETUP_SMOKE_COMMAND : CHAT_SETUP_NEXT_COMMAND
    ],
    boundary: "/status is a local snapshot: no credential read, backend delivery check, shell, network, write, or model turn"
  };
}

function parseJsonOnlyStatusArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function formatStatusArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/status",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/status --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /status only accepts --json.",
    `  Extra arguments: ${args}`,
    "  Try: /status --json",
    "  Search: /help status",
    ""
  ].join("\n");
}
