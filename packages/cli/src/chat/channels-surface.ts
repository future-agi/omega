import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  buildMessagingHandoffPath,
  type ChatMessagingHandoffPath
} from "./connection-surface.js";
import {
  buildWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

const CHAT_CHANNELS_STATUS_PROTOCOL = "omega-chat-channels-status/v0";
const CHAT_CHANNELS_LOCAL_SNAPSHOT_PROTOCOL = "omega-chat-channels-local-snapshot/v0";
const CHANNEL_ALIASES = ["/channel", "/messaging-status", "/remotes"] as const;

export type ChatDeliveryChannelId =
  | "terminal"
  | "messaging-app"
  | "mobile-remote"
  | "handoff-export";

export type ChatDeliveryChannelStatus = "available" | "next-action" | "setup-required";
export type ChatDeliveryChannelSetupStatus = "ready" | "setup-required";
export type ChatDeliveryChannelConnectionState = "connected" | "disconnected" | "next-action";
export type ChatChannelsLiveMessagingState =
  | "not-enabled-by-receipt"
  | "setup-policy-configured"
  | "setup-not-complete";

export interface ChannelsSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly localSnapshot?: ChatChannelsLocalSnapshot;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatChannelsLocalSnapshot {
  readonly protocol: typeof CHAT_CHANNELS_LOCAL_SNAPSHOT_PROTOCOL;
  readonly status: "local-only";
  readonly checksRun: false;
  readonly session: {
    readonly id: string;
    readonly projectId: string;
  };
  readonly terminal: {
    readonly isTty: boolean;
    readonly usingReadline: boolean;
  };
  readonly realtime: {
    readonly attached: boolean;
    readonly sessionId?: string;
    readonly serverUrl?: string;
  };
  readonly backgroundTasks: {
    readonly total: number;
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    readonly stale: number;
    readonly cancelled: number;
  };
  readonly setup?: ChatChannelsSetupPolicySnapshot;
  readonly commands: {
    readonly status: "/status --json";
    readonly copyContext: "/copy-context --json";
    readonly notifications: "/notifications --json";
    readonly handoff: "/handoff --json";
    readonly sessions: "/sessions --json";
    readonly realtime: "/realtime --json";
  };
  readonly safety: {
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly opensBrowser: false;
    readonly startsOAuth: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly writes: false;
    readonly modelTurn: false;
  };
}

export interface ChatChannelsSetupPolicySnapshot {
  readonly configured: boolean;
  readonly completed: boolean;
  readonly realtimePolicy?: string;
  readonly notificationPolicy?: string;
  readonly smokePreference?: string;
}

export interface ChatChannelStatusRow {
  readonly id: ChatDeliveryChannelId;
  readonly label: string;
  readonly status: ChatDeliveryChannelStatus;
  readonly connectionState: ChatDeliveryChannelConnectionState;
  readonly setupStatus: ChatDeliveryChannelSetupStatus;
  readonly available: boolean;
  readonly detail: string;
  readonly affordance: string;
  readonly commands: readonly string[];
  readonly hiddenLegacyCommands: readonly string[];
  readonly nextSafeCommand: string;
  readonly nextSafeReason: string;
  readonly executesInReceipt: false;
}

export interface ChatChannelStatusCheck {
  readonly id: ChatDeliveryChannelId;
  readonly label: string;
  readonly status: ChatDeliveryChannelStatus;
  readonly connectionState: ChatDeliveryChannelConnectionState;
  readonly setupStatus: ChatDeliveryChannelSetupStatus;
  readonly available: boolean;
  readonly check: "static-local";
  readonly affordance: string;
  readonly nextSafeCommand: string;
  readonly executesInReceipt: false;
}

export interface ChatChannelNextAction {
  readonly id: ChatDeliveryChannelId;
  readonly label: string;
  readonly connectionState: ChatDeliveryChannelConnectionState;
  readonly command: string;
  readonly reason: string;
  readonly affordance: string;
  readonly executesInReceipt: false;
}

export interface ChatChannelsStatusReceipt {
  readonly protocol: typeof CHAT_CHANNELS_STATUS_PROTOCOL;
  readonly command: "/channels";
  readonly aliases: typeof CHANNEL_ALIASES;
  readonly source: "chat-channels-surface";
  readonly invokedAs: string;
  readonly status: "ready";
  readonly localSnapshot?: ChatChannelsLocalSnapshot;
  readonly summary: {
    readonly channels: number;
    readonly available: number;
    readonly setupRequired: number;
    readonly connectionStates: {
      readonly connected: number;
      readonly disconnected: number;
      readonly nextAction: number;
    };
    readonly setupStatus: "partial";
    readonly checksRun: false;
    readonly localOnly: true;
    readonly receiptOnly: true;
    readonly liveMessaging: ChatChannelsLiveMessagingState;
    readonly setupPolicy?: ChatChannelsSetupPolicySnapshot;
  };
  readonly rows: readonly ChatChannelStatusRow[];
  readonly checks: readonly ChatChannelStatusCheck[];
  readonly nextActions: readonly ChatChannelNextAction[];
  readonly messagingHandoff: ChatMessagingHandoffPath;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly opensBrowser: false;
    readonly startsOAuth: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly noModelTurn: true;
    readonly noNetwork: true;
    readonly noShell: true;
    readonly noWrites: true;
    readonly noOAuth: true;
    readonly noBrowser: true;
    readonly noSecrets: true;
  };
}

interface ParsedChannelsCommand {
  readonly ok: true;
  readonly json: boolean;
}

interface InvalidChannelsCommand {
  readonly ok: false;
  readonly json: boolean;
  readonly args: string;
}

const CHANNEL_ROWS: readonly ChatChannelStatusRow[] = [
  {
    id: "terminal",
    label: "Terminal",
    status: "available",
    connectionState: "connected",
    setupStatus: "ready",
    available: true,
    detail: "current local terminal chat is active",
    affordance: "interactive local chat and command receipts",
    commands: ["/status --json", "/help --home", "/terminal-setup --json"],
    hiddenLegacyCommands: [],
    nextSafeCommand: "/status --json",
    nextSafeReason: "Inspect the current terminal chat session without starting a model turn.",
    executesInReceipt: false
  },
  {
    id: "messaging-app",
    label: "Manual messaging handoff",
    status: "next-action",
    connectionState: "next-action",
    setupStatus: "setup-required",
    available: true,
    detail: "manual paste handoff is available; live delivery setup stays outside chat",
    affordance: "copy context, handoff receipt, channel status, notification posture, and connect guide",
    commands: buildMessagingHandoffPath().localNextCommands,
    hiddenLegacyCommands: [],
    nextSafeCommand: "/copy-context --json",
    nextSafeReason: "Package the current chat context for manual paste into an external conversation without browser, network, live delivery, or workspace writes.",
    executesInReceipt: false
  },
  {
    id: "mobile-remote",
    label: "External continuation",
    status: "setup-required",
    connectionState: "disconnected",
    setupStatus: "setup-required",
    available: false,
    detail: "remote or mobile continuation is external setup; this receipt opens no sockets or control plane",
    affordance: "receipt-only remote posture, realtime attach guidance, and session continuation",
    commands: ["/remote-control --json", "/realtime --json", "/sessions --json"],
    hiddenLegacyCommands: [],
    nextSafeCommand: "/remote-control --json",
    nextSafeReason: "Inspect receipt-only remote posture and session continuation choices first.",
    executesInReceipt: false
  },
  {
    id: "handoff-export",
    label: "Handoff/export",
    status: "available",
    connectionState: "connected",
    setupStatus: "ready",
    available: true,
    detail: "/handoff --json creates a local continuation receipt; /export --json keeps transcript export available",
    affordance: "deterministic local continuation and transcript export",
    commands: ["/handoff --json", "/export --json", "/sessions --json"],
    hiddenLegacyCommands: [],
    nextSafeCommand: "/handoff --json",
    nextSafeReason: "Run /handoff --json to emit deterministic continuation context for another terminal or operator.",
    executesInReceipt: false
  }
];

export function createChannelsSlashCommand<Ctx>(
  input: ChannelsSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/channels",
    aliases: CHANNEL_ALIASES,
    summary: "show local delivery channel status for terminal, messaging, remote, and handoff",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseChannelsCommand(input, line);
      if (!parsed.ok) {
        writeOut(input.io, formatChannelsArgumentError(line, slashToken(line), parsed.args, parsed.json));
        return;
      }
      const receipt = buildChatChannelsStatusReceipt({
        invokedAs: slashToken(line) || "/channels",
        ...(input.localSnapshot !== undefined ? { localSnapshot: input.localSnapshot } : {}),
        ...(input.getLastWorkflowReceipt !== undefined
          ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) }
          : {})
      });
      writeOut(input.io, formatChatChannelsStatusReceipt(receipt, parsed.json));
    }
  };
}

export function buildChatChannelsStatusReceipt(input: {
  readonly invokedAs?: string;
  readonly localSnapshot?: ChatChannelsLocalSnapshot;
  readonly workflow?: ChatWorkflowCockpitSummary;
} = {}): ChatChannelsStatusReceipt {
  const rows = CHANNEL_ROWS;
  const messagingHandoff = buildMessagingHandoffPath();
  const setupPolicy = input.localSnapshot?.setup;
  const checks = rows.map((row): ChatChannelStatusCheck => ({
    id: row.id,
    label: row.label,
    status: row.status,
    connectionState: row.connectionState,
    setupStatus: row.setupStatus,
    available: row.available,
    check: "static-local",
    affordance: row.affordance,
    nextSafeCommand: row.nextSafeCommand,
    executesInReceipt: false
  }));
  const nextActions = rows.map((row): ChatChannelNextAction => ({
    id: row.id,
    label: row.label,
    connectionState: row.connectionState,
    command: row.nextSafeCommand,
    reason: row.nextSafeReason,
    affordance: row.affordance,
    executesInReceipt: false
  }));
  return {
    protocol: CHAT_CHANNELS_STATUS_PROTOCOL,
    command: "/channels",
    aliases: CHANNEL_ALIASES,
    source: "chat-channels-surface",
    invokedAs: input.invokedAs ?? "/channels",
    status: "ready",
    ...(input.localSnapshot !== undefined ? { localSnapshot: input.localSnapshot } : {}),
    summary: {
      channels: rows.length,
      available: rows.filter((row) => row.available).length,
      setupRequired: rows.filter((row) => row.status === "setup-required").length,
      connectionStates: {
        connected: rows.filter((row) => row.connectionState === "connected").length,
        disconnected: rows.filter((row) => row.connectionState === "disconnected").length,
        nextAction: rows.filter((row) => row.connectionState === "next-action").length
      },
      setupStatus: "partial",
      checksRun: false,
      localOnly: true,
      receiptOnly: true,
      liveMessaging: channelLiveMessagingState(setupPolicy),
      ...(setupPolicy !== undefined ? { setupPolicy } : {})
    },
    rows,
    checks,
    nextActions,
    messagingHandoff,
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    next: dedupeCommands([
      "/status --json",
      ...messagingHandoff.localNextCommands,
      "/remote-control --json",
      "/sessions --json"
    ]),
    safety: {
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
    }
  };
}

export function formatChatChannelsStatusReceipt(
  receipt: ChatChannelsStatusReceipt,
  json: boolean
): string {
  if (json) {
    return `${JSON.stringify({ channels: receipt })}\n`;
  }
  // Human view: what each channel means in plain words + the one action that changes it. All
  // boundary/audit/protocol internals stay in --json only.
  return [
    "",
    "  Channels — how Omega can reach you",
    "    This terminal: connected — you're chatting here now",
    "    Slack / email / other apps: not set up. Omega can prepare a message for you to paste yourself.",
    "    Remote or mobile: not set up — /remote-control explains the options",
    "    Save / hand off this chat: ready — /handoff saves it for another terminal",
    "    Next: /copy-context — copy this conversation to share it anywhere",
    "    Nothing was changed by this command. Details: /channels --json",
    ""
  ].join("\n");
}

function channelLiveMessagingState(setup: ChatChannelsSetupPolicySnapshot | undefined): ChatChannelsLiveMessagingState {
  if (setup === undefined) {
    return "not-enabled-by-receipt";
  }
  if (setup.completed || setup.notificationPolicy !== undefined || setup.realtimePolicy !== undefined) {
    return "setup-policy-configured";
  }
  return "setup-not-complete";
}

function parseChannelsCommand(
  input: Pick<ChannelsSlashCommandInput, "json">,
  line: string
): ParsedChannelsCommand | InvalidChannelsCommand {
  const args = line.trim().split(/\s+/).slice(1);
  const json = input.json || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length > 0) {
    return { ok: false, json, args: args.join(" ") };
  }
  return { ok: true, json };
}

function formatChannelsArgumentError(
  line: string,
  token: string,
  args: string,
  json: boolean
): string {
  const commandToken = token || "/channels";
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: commandToken,
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: [
      `${commandToken} --json`,
      "/channels",
      "/messaging-status --json"
    ],
    next: {
      help: "/help channels",
      commandsJson: "/commands channels --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${commandToken} doesn't take arguments.`,
    `  Try: ${commandToken}`,
    "  (add --json for machine-readable output) · /help channels",
    ""
  ].join("\n");
}

function dedupeCommands(commands: readonly string[]): readonly string[] {
  return [...new Set(commands)];
}
