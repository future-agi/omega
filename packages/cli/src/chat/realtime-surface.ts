import type { DurableRunStore } from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import {
  formatControlReceipt
} from "./operator-state.js";
import {
  buildChatRealtimeStatus,
  formatChatRealtimeStatus,
  parseRealtimeSlashArgs,
  type ChatRealtimeHealthRef,
  type ChatRealtimeStatus
} from "./realtime-status.js";
import {
  persistRealtimeAttachment,
  type ChatSessionRealtimeAttachment
} from "./session-controls.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatCommandIo } from "./types.js";
import { hasFlag, valueAfter, writeOut } from "./utils.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
export const REALTIME_CONTROL_PROTOCOL = "omega-chat-realtime-control/v0";
const REALTIME_INSPECTION_PROTOCOL = "omega-chat-realtime-inspection/v0";
const REALTIME_INSPECTION_BRIDGE_PROTOCOL = "omega-chat-realtime-inspection-bridge/v0";
const REALTIME_ATTACHMENT_AUDIT_PROTOCOL = "omega-chat-realtime-attachment-audit/v0";
const REALTIME_ATTACH_VALID = [
  "/realtime attach <sessionId> --server <url>",
  "/realtime attach --session <sessionId> --server <url>",
  "/realtime attach <sessionId> (when a personal-process server is discoverable)"
] as const;
const REALTIME_ATTACH_EXAMPLES = [
  "/realtime attach rt_123 --server http://localhost:8787 --json",
  "/realtime attach --session rt_123 --server http://localhost:8787"
] as const;
const REALTIME_STATUS_VALUE_FLAGS = new Set([
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--state",
  "--session",
  "--session-id",
  "--timeout-ms"
]);
const REALTIME_STATUS_FLAG_ARGS = new Set(["--json", "--live", "--probe"]);
const REALTIME_NOTIFICATION_FLAG_ARGS = new Set(["--once"]);
const REALTIME_NOTIFICATION_SUBCOMMANDS = new Set(["notification", "notifications", "receipt", "receipts", "watch"]);
const REALTIME_INSPECTION_SUBCOMMANDS = new Set(["list", "get", "events", "replay", "stats", "close"]);
const REALTIME_INSPECTION_VALUE_FLAGS = new Set([
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--state",
  "--reason",
  "--timeout-ms"
]);
const REALTIME_INSPECTION_FLAG_ARGS = new Set(["--json", "--live", "--probe"]);
const REALTIME_INSPECTION_VALID = [
  "/realtime list [--live] --json",
  "/realtime get <sessionId> [--live] [--timeout-ms <ms>] --json",
  "/realtime events <sessionId> [--live] --json",
  "/realtime replay <sessionId> [--live] --json",
  "/realtime stats <sessionId> [--live] --json",
  "/realtime close <sessionId> [--live] --json"
] as const;
const REALTIME_INSPECTION_EXAMPLES = [
  "/realtime list --live --json",
  "/realtime get rt_123 --live --json",
  "/realtime events rt_123 --live --json",
  "/realtime replay rt_123 --live --json",
  "/realtime stats rt_123 --live --json",
  "/realtime close rt_123 --live --json"
] as const;
const REALTIME_STATUS_VALID = [
  "/realtime [<sessionId>] [--server <url>] [--live] [--json]",
  "/realtime --state <path> --json",
  "/realtime notifications --once --server <url> --json"
] as const;
const REALTIME_STATUS_EXAMPLES = [
  "/realtime --json",
  "/realtime rt_123 --server http://localhost:8787 --live --timeout-ms 5000 --json",
  "/realtime notifications --once --server http://localhost:8787 --json"
] as const;

export interface RealtimeSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly getAgentId: () => string;
  readonly getModel: () => string;
  readonly getProviderId: () => string;
  readonly sessionStore: DurableRunStore;
  readonly sessionRecordId: string;
  readonly getAttachment: () => ChatSessionRealtimeAttachment | undefined;
  readonly setAttachment: (attachment: ChatSessionRealtimeAttachment | undefined) => void;
  readonly buildHealthRef: (realtimeStatus: ChatRealtimeStatus) => Promise<ChatRealtimeHealthRef>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly now?: () => string;
}

type RealtimeInspectionAction = "list" | "get" | "events" | "replay" | "stats" | "close";

interface ChatRealtimeInspectionReceipt {
  readonly protocol: typeof REALTIME_INSPECTION_PROTOCOL;
  readonly status: "no-store" | "live-probe";
  readonly action: RealtimeInspectionAction;
  readonly input: string;
  readonly sessionId?: string;
  readonly requestedJson: boolean;
  readonly live?: ChatRealtimeStatus["live"];
  readonly store: {
    readonly accessible: false;
    readonly kind: "realtime-server-store";
    readonly reason: string;
  };
  readonly server: {
    readonly url?: string;
    readonly source: ChatRealtimeStatus["serverSource"];
    readonly statePath: string;
    readonly apiKeyEnv?: string;
    readonly personalProcess?: ChatRealtimeStatus["personalProcess"];
    readonly personalProcessReadError?: string;
  };
  readonly operation: {
    readonly chatExecutes: boolean;
    readonly chatMode: "receipt-only" | "explicit-live-probe";
    readonly cliMethod: "GET" | "POST";
    readonly topLevelCommandMayMutate: boolean;
    readonly mutationExecuted: false;
    readonly classification: "operator-read-only-inspection" | "operator-posts-transport-stats-sample" | "operator-closes-session";
  };
  readonly commands: {
    readonly topLevel: string;
    readonly chatStatus: string;
    readonly chatLiveProbe: string;
    readonly attach?: string;
  };
  readonly bridge: ChatRealtimeInspectionBridge;
  readonly safety: {
    readonly receiptOnly: boolean;
    readonly noImplicitNetwork: true;
    readonly liveNetwork: boolean;
    readonly startsServer: false;
    readonly opensLiveSession: false;
    readonly readsSecrets: false;
    readonly writes: false;
    readonly modelTurn: false;
    readonly topLevelCommandNotRun: true;
  };
  readonly next: readonly string[];
}

interface ChatRealtimeInspectionBridge {
  readonly protocol: typeof REALTIME_INSPECTION_BRIDGE_PROTOCOL;
  readonly command: "/realtime <action> --json";
  readonly sourceCommand: string;
  readonly kind: "realtime-inspection";
  readonly action: RealtimeInspectionAction;
  readonly sessionId?: string;
  readonly status: ChatRealtimeInspectionReceipt["status"];
  readonly topLevelCommand: string;
  readonly topLevelCommandNotRun: true;
  readonly topLevelCommandExecuted: false;
  readonly topLevelCommandMayMutate: boolean;
  readonly mode: "receipt-only-realtime-inspection" | "explicit-live-probe";
  readonly chatExecutes: "no-network-receipt-only" | "bounded-realtime-status-read";
  readonly storeAccessible: false;
  readonly liveProbeExecuted: boolean;
  readonly liveNetwork: boolean;
  readonly serverSource: ChatRealtimeStatus["serverSource"];
  readonly mutationExecuted: false;
  readonly commandExecution: false;
}

export function createRealtimeSlashCommand<Ctx>(
  input: RealtimeSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/realtime",
    summary: "realtime receipt inspection; --server selects an endpoint, live network only with explicit --live or --probe",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      await runRealtimeCommand(input, line);
    }
  };
}

async function runRealtimeCommand(input: RealtimeSlashCommandInput, line: string): Promise<void> {
  const commandArgs = parseRealtimeSlashArgs(line);
  const realtimeJson = input.json || commandArgs.includes("--json");
  const subcommand = commandArgs[0]?.toLowerCase();
  if (isRealtimeInspectionSubcommand(subcommand)) {
    await runRealtimeInspection(input, line, commandArgs, subcommand, realtimeJson);
    return;
  }
  if (subcommand === "attach") {
    await runRealtimeAttach(input, line, commandArgs, realtimeJson);
    return;
  }
  if (subcommand === "detach" || subcommand === "clear" || subcommand === "disconnect") {
    await runRealtimeDetach(input, realtimeJson);
    return;
  }
  await runRealtimeStatus(input, line, commandArgs, realtimeJson);
}

async function runRealtimeInspection(
  input: RealtimeSlashCommandInput,
  line: string,
  commandArgs: readonly string[],
  action: RealtimeInspectionAction,
  realtimeJson: boolean
): Promise<void> {
  const inspectionArgs = commandArgs.slice(1);
  const parsed = parseRealtimeInspectionArgs(action, inspectionArgs);
  if ("error" in parsed) {
    writeOut(input.io, formatRealtimeInspectionCommandError(line, commandArgs, action, parsed.error, realtimeJson));
    return;
  }
  const statusArgs = realtimeInspectionStatusArgs(action, inspectionArgs, input.getAttachment());
  const realtimeStatus = await buildRealtimeStatus(
    input,
    statusArgs,
    realtimeJson,
    action === "list" && realtimeInspectionLiveRequested(inspectionArgs) ? undefined : input.getAttachment()
  );
  const receipt = buildRealtimeInspectionReceipt({
    action,
    line,
    realtimeJson,
    realtimeStatus,
    ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
    ...(parsed.reason !== undefined ? { reason: parsed.reason } : {})
  });
  writeOut(input.io, formatRealtimeInspectionReceipt(receipt, realtimeJson));
}

async function runRealtimeAttach(
  input: RealtimeSlashCommandInput,
  line: string,
  commandArgs: readonly string[],
  realtimeJson: boolean
): Promise<void> {
  const attachArgs = commandArgs.slice(1);
  const attachedSessionId = valueAfter(attachArgs, "--session") ??
    valueAfter(attachArgs, "--session-id") ??
    firstPositionalRealtimeArg(attachArgs);
  if (attachedSessionId === undefined) {
    writeOut(input.io, formatRealtimeAttachCommandError(
      line,
      commandArgs,
      "missing remote realtime session id",
      realtimeJson
    ));
    return;
  }
  const status = await buildRealtimeStatus(input, attachArgs, realtimeJson);
  if (status.serverUrl === undefined) {
    writeOut(input.io, formatRealtimeAttachCommandError(
      line,
      commandArgs,
      "missing realtime server",
      realtimeJson
    ));
    return;
  }
  const attachment: ChatSessionRealtimeAttachment = {
    sessionId: attachedSessionId,
    serverUrl: status.serverUrl,
    attachedAt: input.now?.() ?? new Date().toISOString(),
    source: "operator",
    ...(status.serverApiKeyEnv !== undefined ? { serverApiKeyEnv: status.serverApiKeyEnv } : {})
  };
  input.setAttachment(attachment);
  await persistRealtimeAttachment(input.sessionStore, input.sessionRecordId, attachment);
  writeOut(input.io, formatRealtimeControlReceipt({
    attached: true,
    attachmentPersisted: true,
    validation: "not-run",
    detail: "local realtime attachment saved; remote server/session was not probed or validated",
    sessionId: attachment.sessionId,
    serverUrl: attachment.serverUrl,
    attachedAt: attachment.attachedAt,
    audit: realtimeAttachmentAudit("attach", true),
    safety: realtimeAttachmentSafety(),
    next: "/realtime --live"
  }, realtimeJson));
}

async function runRealtimeDetach(input: RealtimeSlashCommandInput, realtimeJson: boolean): Promise<void> {
  const previous = input.getAttachment();
  input.setAttachment(undefined);
  await persistRealtimeAttachment(input.sessionStore, input.sessionRecordId, undefined);
  writeOut(input.io, formatRealtimeControlReceipt({
    attached: false,
    attachmentPersisted: true,
    validation: "not-run",
    detail: "local realtime attachment cleared; remote server/session was not probed or closed",
    previousSessionId: previous?.sessionId ?? "none",
    audit: realtimeAttachmentAudit("detach", true),
    safety: realtimeAttachmentSafety(),
    next: "/realtime --json"
  }, realtimeJson));
}

function formatRealtimeControlReceipt(payload: Record<string, unknown>, json: boolean): string {
  return formatControlReceipt("realtime", json ? { protocol: REALTIME_CONTROL_PROTOCOL, ...payload } : payload, json);
}

async function runRealtimeStatus(
  input: RealtimeSlashCommandInput,
  line: string,
  commandArgs: readonly string[],
  realtimeJson: boolean
): Promise<void> {
  const error = realtimeStatusArgumentError(commandArgs);
  if (error !== undefined) {
    writeOut(input.io, formatRealtimeStatusCommandError(line, commandArgs, error, realtimeJson));
    return;
  }
  const realtimeStatus = await buildRealtimeStatus(input, commandArgs, realtimeJson, input.getAttachment());
  const health = await input.buildHealthRef(realtimeStatus);
  const workflow = input.getLastWorkflowReceipt !== undefined
    ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
    : undefined;
  writeOut(input.io, formatChatRealtimeStatus(realtimeStatus, health, workflow));
}

function buildRealtimeStatus(
  input: RealtimeSlashCommandInput,
  commandArgs: readonly string[],
  realtimeJson: boolean,
  attachment?: ChatSessionRealtimeAttachment
): Promise<ChatRealtimeStatus> {
  return buildChatRealtimeStatus({
    json: realtimeJson,
    commandArgs,
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    chatSessionId: input.sessionId,
    agentId: input.getAgentId(),
    model: input.getModel(),
    providerId: input.getProviderId(),
    ...(input.io.env !== undefined ? { env: input.io.env } : {}),
    ...(input.io.fetch !== undefined ? { fetch: input.io.fetch } : {}),
    ...(attachment !== undefined ? { attachment } : {})
  });
}

function realtimeAttachmentAudit(action: "attach" | "detach", persisted: boolean): Record<string, unknown> {
  return {
    protocol: REALTIME_ATTACHMENT_AUDIT_PROTOCOL,
    surface: "realtime-surface",
    action,
    scope: "chat-session",
    stateMutation: persisted ? "session-realtime-attachment" : "none",
    persistedToSessionStore: persisted,
    remoteValidation: "not-run",
    commandExecution: false,
    topLevelCommandNotRun: true,
    backendMessaging: false,
    liveNetwork: false,
    startsServer: false,
    opensLiveSession: false,
    readsSecrets: false,
    modelTurn: false
  };
}

function realtimeAttachmentSafety(): Record<string, unknown> {
  return {
    localSessionStateWrite: true,
    remoteServerValidated: false,
    liveNetwork: false,
    startsServer: false,
    opensLiveSession: false,
    readsSecrets: false,
    commandExecution: false,
    modelTurn: false
  };
}

function firstPositionalRealtimeArg(args: readonly string[]): string | undefined {
  const valueFlags = new Set(["--server", "--server-url", "--server-api-key-env", "--state", "--session", "--session-id", "--timeout-ms"]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.has(arg)) {
        index += 1;
      }
      continue;
    }
    if (arg !== "help") {
      return arg;
    }
  }
  return undefined;
}

function realtimeStatusArgumentError(
  commandArgs: readonly string[]
): { readonly reason: "invalid-arguments" | "missing-arguments"; readonly detail: string; readonly flag?: string } | undefined {
  const notificationMode = REALTIME_NOTIFICATION_SUBCOMMANDS.has(commandArgs[0]?.toLowerCase() ?? "");
  for (let index = 0; index < commandArgs.length; index += 1) {
    const arg = commandArgs[index]!;
    if (!arg.startsWith("--")) {
      continue;
    }
    if (REALTIME_STATUS_VALUE_FLAGS.has(arg)) {
      const value = commandArgs[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return {
          reason: "missing-arguments",
          detail: `missing value for ${arg}`,
          flag: arg
        };
      }
      if (arg === "--timeout-ms" && !isValidRealtimeTimeoutMs(value)) {
        return {
          reason: "invalid-arguments",
          detail: "--timeout-ms expects a positive integer between 100 and 60000",
          flag: arg
        };
      }
      index += 1;
      continue;
    }
    if (REALTIME_STATUS_FLAG_ARGS.has(arg) || (notificationMode && REALTIME_NOTIFICATION_FLAG_ARGS.has(arg))) {
      continue;
    }
    return {
      reason: "invalid-arguments",
      detail: `unknown option ${arg}`,
      flag: arg
    };
  }
  return undefined;
}

function parseRealtimeInspectionArgs(
  action: RealtimeInspectionAction,
  args: readonly string[]
): {
  readonly sessionId?: string;
  readonly reason?: string;
} | {
  readonly error: { readonly reason: "invalid-arguments" | "missing-arguments"; readonly detail: string; readonly flag?: string };
} {
  const positionals: string[] = [];
  let reason: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    if (REALTIME_INSPECTION_VALUE_FLAGS.has(arg)) {
      if (arg === "--reason" && action !== "close") {
        return {
          error: {
            reason: "invalid-arguments",
            detail: "--reason is only valid for /realtime close",
            flag: arg
          }
        };
      }
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return {
          error: {
            reason: "missing-arguments",
            detail: `missing value for ${arg}`,
            flag: arg
          }
        };
      }
      if (arg === "--timeout-ms" && !isValidRealtimeTimeoutMs(value)) {
        return {
          error: {
            reason: "invalid-arguments",
            detail: "--timeout-ms expects a positive integer between 100 and 60000",
            flag: arg
          }
        };
      }
      if (arg === "--reason") {
        reason = value;
      }
      index += 1;
      continue;
    }
    if (REALTIME_INSPECTION_FLAG_ARGS.has(arg)) {
      continue;
    }
    return {
      error: {
        reason: "invalid-arguments",
        detail: `unknown option ${arg}`,
        flag: arg
      }
    };
  }
  if (action === "list") {
    if (positionals.length > 0) {
      return {
        error: {
          reason: "invalid-arguments",
          detail: `unexpected session id ${positionals[0]} for /realtime list`
        }
      };
    }
    return {};
  }
  if (positionals.length === 0) {
    return {
      error: {
        reason: "missing-arguments",
        detail: "missing realtime session id"
      }
    };
  }
  if (positionals.length > 1) {
    return {
      error: {
        reason: "invalid-arguments",
        detail: `unexpected argument ${positionals[1]}`
      }
    };
  }
  return {
    sessionId: positionals[0]!,
    ...(reason !== undefined ? { reason } : {})
  };
}

function realtimeInspectionLiveRequested(args: readonly string[]): boolean {
  return hasFlag(args, "--live") || hasFlag(args, "--probe");
}

function isValidRealtimeTimeoutMs(value: string): boolean {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 100 && parsed <= 60_000;
}

function realtimeInspectionStatusArgs(
  action: RealtimeInspectionAction,
  args: readonly string[],
  attachment: ChatSessionRealtimeAttachment | undefined
): readonly string[] {
  if (
    action !== "list" ||
    !realtimeInspectionLiveRequested(args) ||
    attachment === undefined ||
    valueAfter(args, "--server") !== undefined ||
    valueAfter(args, "--server-url") !== undefined
  ) {
    return args;
  }
  return [
    ...args,
    "--server",
    attachment.serverUrl,
    ...(attachment.serverApiKeyEnv !== undefined ? ["--server-api-key-env", attachment.serverApiKeyEnv] : [])
  ];
}

function buildRealtimeInspectionReceipt(input: {
  readonly action: RealtimeInspectionAction;
  readonly line: string;
  readonly realtimeJson: boolean;
  readonly realtimeStatus: ChatRealtimeStatus;
  readonly sessionId?: string;
  readonly reason?: string;
}): ChatRealtimeInspectionReceipt {
  const liveRequested = input.realtimeStatus.live?.requested === true;
  const topLevel = realtimeTopLevelCommand(input.action, input.realtimeStatus, input.sessionId, input.reason);
  const chatLiveProbe = input.sessionId !== undefined
    ? `/realtime ${shellArg(input.sessionId)} --live --json`
    : "/realtime --live --json";
  const attach = input.sessionId !== undefined
    ? `/realtime attach ${shellArg(input.sessionId)} --server ${input.realtimeStatus.serverUrl !== undefined ? shellArg(input.realtimeStatus.serverUrl) : "<server>"} --json`
    : undefined;
  const classification = realtimeInspectionClassification(input.action);
  const status = liveRequested ? "live-probe" : "no-store";
  const topLevelCommandMayMutate = input.action === "stats" || input.action === "close";
  return {
    protocol: REALTIME_INSPECTION_PROTOCOL,
    status,
    action: input.action,
    input: input.line.trim(),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    requestedJson: input.realtimeJson,
    ...(input.realtimeStatus.live !== undefined ? { live: input.realtimeStatus.live } : {}),
    store: {
      accessible: false,
      kind: "realtime-server-store",
      reason: liveRequested
        ? "Chat performed an explicit live server read, but still has no direct realtime server store handle for mutation or durable server writes."
        : "Chat runtime has passive personal-process state and attachments, but no direct realtime server store handle; use --live for an explicit read or the top-level omega realtime command for server-backed records."
    },
    server: {
      ...(input.realtimeStatus.serverUrl !== undefined ? { url: input.realtimeStatus.serverUrl } : {}),
      source: input.realtimeStatus.serverSource,
      statePath: input.realtimeStatus.statePath,
      ...(input.realtimeStatus.serverApiKeyEnv !== undefined ? { apiKeyEnv: input.realtimeStatus.serverApiKeyEnv } : {}),
      ...(input.realtimeStatus.personalProcess !== undefined ? { personalProcess: input.realtimeStatus.personalProcess } : {}),
      ...(input.realtimeStatus.personalProcessReadError !== undefined
        ? { personalProcessReadError: input.realtimeStatus.personalProcessReadError }
        : {})
    },
    operation: {
      chatExecutes: liveRequested,
      chatMode: liveRequested ? "explicit-live-probe" : "receipt-only",
      cliMethod: input.action === "list" || input.action === "get" || input.action === "events" || input.action === "replay"
        ? "GET"
        : "POST",
      topLevelCommandMayMutate,
      mutationExecuted: false,
      classification
    },
    commands: {
      topLevel,
      chatStatus: "/realtime --json",
      chatLiveProbe,
      ...(attach !== undefined ? { attach } : {})
    },
    bridge: realtimeInspectionBridge({
      action: input.action,
      sourceCommand: input.line.trim(),
      status,
      topLevelCommand: topLevel,
      topLevelCommandMayMutate,
      liveRequested,
      serverSource: input.realtimeStatus.serverSource,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {})
    }),
    safety: {
      receiptOnly: !liveRequested,
      noImplicitNetwork: true,
      liveNetwork: liveRequested,
      startsServer: false,
      opensLiveSession: false,
      readsSecrets: false,
      writes: false,
      modelTurn: false,
      topLevelCommandNotRun: true
    },
    next: [
      topLevel,
      "/realtime --json",
      chatLiveProbe
    ]
  };
}

function formatRealtimeInspectionReceipt(receipt: ChatRealtimeInspectionReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ realtimeInspection: receipt })}\n`;
  }
  const server = receipt.server.url !== undefined
    ? `${receipt.server.url} (${receipt.server.source})`
    : `not discovered (${receipt.server.source})`;
  const live = formatRealtimeInspectionLiveLine(receipt.live);
  return [
    "",
    "  realtime inspection:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${receipt.status} · ${receipt.operation.chatMode}`,
    `    action         ${receipt.action}${receipt.sessionId !== undefined ? ` · ${receipt.sessionId}` : ""}`,
    `    bridge         ${receipt.bridge.protocol} · ${receipt.bridge.mode}`,
    `    server         ${server}`,
    ...(live !== undefined ? [`    live probe     ${live}`] : []),
    `    store          unavailable for mutation from chat runtime; use top-level CLI for writes`,
    `    command        ${receipt.commands.topLevel}`,
    `    safety         ${receipt.safety.liveNetwork ? "explicit live network" : "no network"} · no server start · no secret reads · no writes from chat`,
    `    next           ${receipt.next.join(" -> ")}`,
    ""
  ].join("\n");
}

function realtimeInspectionBridge(input: {
  readonly action: RealtimeInspectionAction;
  readonly sourceCommand: string;
  readonly status: ChatRealtimeInspectionReceipt["status"];
  readonly topLevelCommand: string;
  readonly topLevelCommandMayMutate: boolean;
  readonly liveRequested: boolean;
  readonly serverSource: ChatRealtimeStatus["serverSource"];
  readonly sessionId?: string;
}): ChatRealtimeInspectionBridge {
  return {
    protocol: REALTIME_INSPECTION_BRIDGE_PROTOCOL,
    command: "/realtime <action> --json",
    sourceCommand: input.sourceCommand,
    kind: "realtime-inspection",
    action: input.action,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    status: input.status,
    topLevelCommand: input.topLevelCommand,
    topLevelCommandNotRun: true,
    topLevelCommandExecuted: false,
    topLevelCommandMayMutate: input.topLevelCommandMayMutate,
    mode: input.liveRequested ? "explicit-live-probe" : "receipt-only-realtime-inspection",
    chatExecutes: input.liveRequested ? "bounded-realtime-status-read" : "no-network-receipt-only",
    storeAccessible: false,
    liveProbeExecuted: input.liveRequested,
    liveNetwork: input.liveRequested,
    serverSource: input.serverSource,
    mutationExecuted: false,
    commandExecution: false
  };
}

function formatRealtimeInspectionLiveLine(live: ChatRealtimeStatus["live"]): string | undefined {
  if (live === undefined || !live.requested) {
    return undefined;
  }
  if (!live.ok) {
    return `failed · ${live.error}`;
  }
  if (live.mode === "list") {
    const active = live.sessions.filter((session) => session.status === "active").length;
    return `ok · ${live.sessions.length} session(s), ${active} active`;
  }
  return [
    `ok · ${live.selectedSession?.sessionId ?? "unknown"}`,
    live.selectedSession?.status !== undefined ? `status=${live.selectedSession.status}` : undefined,
    live.eventCount !== undefined ? `events=${live.eventCount}` : undefined,
    live.replay?.turnCount !== undefined ? `turns=${live.replay.turnCount}` : undefined,
    live.diagnostics?.transportStatsSampleCount !== undefined ? `stats=${live.diagnostics.transportStatsSampleCount}` : undefined
  ].filter((part): part is string => part !== undefined).join(" · ");
}

function formatRealtimeInspectionCommandError(
  line: string,
  commandArgs: readonly string[],
  action: RealtimeInspectionAction,
  error: { readonly reason: "invalid-arguments" | "missing-arguments"; readonly detail: string; readonly flag?: string },
  json: boolean
): string {
  const input = line.trim();
  const args = commandArgs.join(" ");
  const payload = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input,
    token: "/realtime",
    subcommand: action,
    reason: error.reason,
    ...(args.length > 0 ? { args } : {}),
    detail: error.detail,
    ...(error.flag !== undefined ? { flag: error.flag } : {}),
    valid: REALTIME_INSPECTION_VALID,
    examples: REALTIME_INSPECTION_EXAMPLES,
    next: {
      help: "/help realtime",
      commandsJson: "/commands realtime --json",
      status: "/realtime --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: payload })}\n`;
  }
  return [
    "",
    `  Command not run: /realtime ${action} ${error.detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${REALTIME_INSPECTION_VALID.join(" | ")}`,
    `  Try: ${REALTIME_INSPECTION_EXAMPLES[0]}`,
    "  Search: /help realtime",
    ""
  ].join("\n");
}

function realtimeTopLevelCommand(
  action: RealtimeInspectionAction,
  status: ChatRealtimeStatus,
  sessionId: string | undefined,
  reason: string | undefined
): string {
  const parts = ["omega", "realtime", action];
  if (sessionId !== undefined) {
    parts.push(shellArg(sessionId));
  }
  parts.push("--server", status.serverUrl !== undefined ? shellArg(status.serverUrl) : "<server>");
  if (status.serverApiKeyEnv !== undefined) {
    parts.push("--server-api-key-env", shellArg(status.serverApiKeyEnv));
  }
  if (action === "close" && reason !== undefined) {
    parts.push("--reason", shellArg(reason));
  }
  parts.push("--json");
  return parts.join(" ");
}

function realtimeInspectionClassification(
  action: RealtimeInspectionAction
): ChatRealtimeInspectionReceipt["operation"]["classification"] {
  if (action === "stats") {
    return "operator-posts-transport-stats-sample";
  }
  if (action === "close") {
    return "operator-closes-session";
  }
  return "operator-read-only-inspection";
}

function isRealtimeInspectionSubcommand(value: string | undefined): value is RealtimeInspectionAction {
  return value !== undefined && REALTIME_INSPECTION_SUBCOMMANDS.has(value);
}

function formatRealtimeAttachCommandError(
  line: string,
  commandArgs: readonly string[],
  detail: string,
  json: boolean
): string {
  const input = line.trim();
  const args = commandArgs.join(" ");
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input,
    token: "/realtime",
    subcommand: "attach",
    reason: "missing-arguments",
    ...(args.length > 0 ? { args } : {}),
    detail,
    valid: REALTIME_ATTACH_VALID,
    examples: REALTIME_ATTACH_EXAMPLES,
    next: {
      help: "/help realtime",
      commandsJson: "/commands realtime --json",
      status: "/realtime --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: /realtime attach ${detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${REALTIME_ATTACH_VALID.join(" | ")}`,
    `  Try: ${REALTIME_ATTACH_EXAMPLES.join(" | ")}`,
    "  Search: /help realtime",
    ""
  ].join("\n");
}

function shellArg(value: string): string {
  return /^[A-Za-z0-9_/:.,@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

function formatRealtimeStatusCommandError(
  line: string,
  commandArgs: readonly string[],
  error: { readonly reason: "invalid-arguments" | "missing-arguments"; readonly detail: string; readonly flag?: string },
  json: boolean
): string {
  const input = line.trim();
  const args = commandArgs.join(" ");
  const payload = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input,
    token: "/realtime",
    reason: error.reason,
    ...(args.length > 0 ? { args } : {}),
    detail: error.detail,
    ...(error.flag !== undefined ? { flag: error.flag } : {}),
    valid: REALTIME_STATUS_VALID,
    examples: REALTIME_STATUS_EXAMPLES,
    next: {
      help: "/help realtime",
      commandsJson: "/commands realtime --json",
      status: "/realtime --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: payload })}\n`;
  }
  return [
    "",
    `  Command not run: /realtime ${error.detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${REALTIME_STATUS_VALID.join(" | ")}`,
    `  Try: ${REALTIME_STATUS_EXAMPLES[0]}`,
    "  Search: /help realtime",
    ""
  ].join("\n");
}
