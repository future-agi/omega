import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  CHAT_COMMAND_BACKEND_HIDDEN_TOKENS,
  CHAT_COMMAND_BACKEND_SAFE_LOCAL_ALTERNATIVES,
  CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS
} from "./command-center.js";
import {
  CHAT_MANUAL_HANDOFF_COMMANDS,
  CHAT_MESSAGING_HANDOFF_VERIFY_COMMANDS
} from "./handoff-command-paths.js";
import { connectorById, listConnectors, savedConnectorState, type ConnectorCatalogEntry } from "./connectors.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const CHAT_CONNECTION_GUIDE_PROTOCOL = "omega-chat-connection-guide/v0";
const CHAT_CONNECTION_LOCAL_SNAPSHOT_PROTOCOL = "omega-chat-connection-local-snapshot/v0";
const CHAT_HIDDEN_BACKEND_BOUNDARY_AUDIT_PROTOCOL = "omega-chat-hidden-backend-boundary-audit/v0";
const CHAT_HIDDEN_BACKEND_AUDIT_COMMANDS = CHAT_COMMAND_BACKEND_HIDDEN_TOKENS.filter(
  (command) => command !== "/install-slack-app"
);
type ChatMessagingHandoffVerifyCommands = typeof CHAT_MESSAGING_HANDOFF_VERIFY_COMMANDS;
type ChatMessagingHandoffLocalNextCommands = typeof CHAT_MANUAL_HANDOFF_COMMANDS;

export type ChatConnectionTargetKind = "overview" | "setup" | "apps" | "messaging" | "notifications" | "remote";
export type ChatConnectionCheckKind = Exclude<ChatConnectionTargetKind, "overview">;
export type ChatConnectionCheckStatus = "available" | "selected";
export type ChatConnectionSetupStatus = "ready" | "setup-required" | "external-approval" | "mixed";
export type ChatConnectionState = "connected" | "disconnected" | "next-action" | "mixed";

export interface ConnectionSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly localSnapshot?: ChatConnectionLocalSnapshot;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatConnectionLocalSnapshot {
  readonly protocol: typeof CHAT_CONNECTION_LOCAL_SNAPSHOT_PROTOCOL;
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
  readonly setup?: ChatConnectionSetupPolicySnapshot;
  readonly commands: {
    readonly status: "/status --json";
    readonly sessions: "/sessions --json";
    readonly channels: "/channels --json";
    readonly notifications: "/notifications --json";
    readonly realtime: "/realtime --json";
    readonly tasks: "/tasks --json";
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

export interface ChatConnectionSetupPolicySnapshot {
  readonly configured: boolean;
  readonly completed: boolean;
  readonly realtimePolicy?: string;
  readonly notificationPolicy?: string;
  readonly smokePreference?: string;
}

export interface ChatConnectionGuideRoute {
  readonly id: ChatConnectionCheckKind;
  readonly label: string;
  readonly connectionState: Exclude<ChatConnectionState, "mixed">;
  readonly setupStatus: Exclude<ChatConnectionSetupStatus, "mixed">;
  readonly purpose: string;
  readonly checkCommand: string;
  readonly nextBestCommand: string;
  readonly nextBestReason: string;
  readonly statusLine: string;
  readonly affordance: string;
  readonly commands: readonly string[];
  readonly hiddenLegacyCommands: readonly string[];
  readonly externalSteps: readonly string[];
  readonly executesInReceipt: false;
}

export interface ChatConnectionStatusCheck {
  readonly id: ChatConnectionCheckKind;
  readonly label: string;
  readonly status: ChatConnectionCheckStatus;
  readonly connectionState: Exclude<ChatConnectionState, "mixed">;
  readonly setupStatus: Exclude<ChatConnectionSetupStatus, "mixed">;
  readonly detail: string;
  readonly affordance: string;
  readonly checkCommand: string;
  readonly nextCommand: string;
  readonly executesInReceipt: false;
}

export interface ChatConnectionStatusCard {
  readonly title: "Connection status";
  readonly state: "local-snapshot";
  readonly connectionState: ChatConnectionState;
  readonly checksRun: false;
  readonly selected: ChatConnectionCheckKind | null;
  readonly summary: string;
  readonly receiptOnly: true;
  readonly checks: readonly ChatConnectionStatusCheck[];
}

export interface ChatConnectionNextBestAction {
  readonly target: ChatConnectionCheckKind;
  readonly label: string;
  readonly connectionState: "next-action";
  readonly command: string;
  readonly reason: string;
  readonly setupStatus: Exclude<ChatConnectionSetupStatus, "mixed">;
  readonly executesInReceipt: false;
}

export interface ChatConnectionSetupSummary {
  readonly target: ChatConnectionTargetKind;
  readonly status: ChatConnectionSetupStatus;
  readonly connectionState: ChatConnectionState;
  readonly detail: string;
  readonly nextCommands: readonly string[];
  readonly receiptOnly: true;
}

export interface ChatMessagingHandoffPath {
  readonly protocol: "omega-chat-messaging-handoff-path/v0";
  readonly status: "ready-local-handoff";
  readonly delivery: "manual-paste";
  readonly liveDelivery: "external-setup-required";
  readonly primaryCommand: "/copy-context --json";
  readonly handoffCommand: "/handoff --json";
  readonly verifyCommands: ChatMessagingHandoffVerifyCommands;
  readonly localNextCommands: ChatMessagingHandoffLocalNextCommands;
  readonly path: readonly string[];
  readonly externalSteps: readonly string[];
  readonly fallback: {
    readonly clipboardUnavailable: "use-fallback-text";
    readonly command: "/copy-context --json";
  };
  readonly liveDeliveryBoundary: {
    readonly defaultDelivery: "manual-paste-only";
    readonly liveDeliverySetup: "external-only";
    readonly providerSpecificSetup: "hidden-from-default-human-output";
    readonly backendIntegration: "receipt-only";
    readonly backendDelivery: "unavailable-in-chat";
    readonly cloudDelivery: "hidden-from-default-human-output";
    readonly visibleProviderSetupCommands: false;
  };
  readonly backendBoundaryAudit: ChatHiddenBackendBoundaryAudit;
  readonly backendRequiredFeatures: readonly ChatConnectionBackendRequiredFeature[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly startsOAuth: false;
    readonly opensBrowser: false;
    readonly runsShell: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly writes: false;
    readonly modelTurn: false;
  };
}

export interface ChatHiddenBackendBoundaryAudit {
  readonly protocol: typeof CHAT_HIDDEN_BACKEND_BOUNDARY_AUDIT_PROTOCOL;
  readonly source: "messaging-handoff-path";
  readonly releasePath: typeof CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS;
  readonly defaultDelivery: "manual-paste";
  readonly liveDelivery: "external-setup-required";
  readonly backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup";
  readonly status: "release-safe";
  readonly hiddenByDefault: true;
  readonly safeLocalAlternatives: readonly string[];
  readonly explicitReceiptCommands: readonly string[];
  readonly hiddenHumanCommands: readonly string[];
  readonly blockedEffects: {
    readonly startsOAuth: false;
    readonly opensBrowser: false;
    readonly startsServer: false;
    readonly cloudProvisioning: false;
    readonly backendDelivery: false;
    readonly liveNetworkByDefault: false;
    readonly readsSecrets: false;
    readonly writesWorkspace: false;
    readonly modelTurn: false;
  };
  readonly features: readonly ChatHiddenBackendBoundaryAuditFeature[];
  readonly safety: {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly localTerminalOnly: true;
    readonly noCloudImplementation: true;
    readonly noBackendProvisioning: true;
    readonly noImplicitLiveNetwork: true;
  };
}

export interface ChatHiddenBackendBoundaryAuditFeature {
  readonly id:
    | "live-messaging-delivery"
    | "cloud-routing"
    | "browser-auth"
    | "provider-webhook"
    | "remote-control"
    | "realtime-live-probe";
  readonly defaultVisibility: "hidden" | "receipt-only" | "manual-only";
  readonly releaseDisposition: "manual-handoff" | "hidden-until-explicit-receipt" | "explicit-live-only";
  readonly defaultCommand: string;
  readonly visibleInDefaultHumanOutput: false;
  readonly requiresExplicitCommand: true;
  readonly detail: string;
}

export interface ChatConnectionBackendRequiredFeature {
  readonly id: "live-messaging-delivery" | "cloud-routing" | "browser-auth" | "provider-webhook";
  readonly status: "hidden-from-default-output" | "receipt-only" | "unavailable-in-chat";
  readonly detail: string;
  readonly receiptOnly: true;
  readonly visibleProviderSetupCommands: false;
}

export interface ChatConnectionGuideReceipt {
  readonly protocol: typeof CHAT_CONNECTION_GUIDE_PROTOCOL;
  readonly command: "/connect";
  readonly aliases: readonly ["/connections", "/messaging"];
  readonly source: "chat-connection-surface";
  readonly invokedAs: string;
  readonly status: "receipt-only";
  readonly target: {
    readonly raw?: string;
    readonly normalized: string;
    readonly inferredKind: ChatConnectionTargetKind;
  };
  readonly localSnapshot?: ChatConnectionLocalSnapshot;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly statusCard: ChatConnectionStatusCard;
  readonly setup: ChatConnectionSetupSummary;
  readonly messagingHandoff: ChatMessagingHandoffPath;
  readonly routes: readonly ChatConnectionGuideRoute[];
  readonly nextBestAction: ChatConnectionNextBestAction;
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly noOAuth: true;
    readonly noBrowser: true;
    readonly noShell: true;
    readonly noSecrets: true;
    readonly noNetwork: true;
    readonly noModel: true;
    readonly runsCommands: false;
    readonly startsOAuth: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly opensBrowser: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

interface ParsedConnectionCommand {
  readonly json: boolean;
  readonly target: string;
}

export function createConnectionSlashCommand<Ctx>(
  input: ConnectionSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/connect",
    aliases: ["/connections", "/messaging"],
    hiddenCompletionAliases: ["/messaging"],
    summary: "show local/manual connection handoff guide; live delivery requires external setup",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseConnectionCommand(input, line);
      // The full-screen chat takes `/connect <id>` before it gets here, so only a chat that cannot save a connector does this.
      const connector = !parsed.json && slashToken(line.trim())?.toLowerCase() === "/connect" ? connectorById(parsed.target.toLowerCase()) : undefined;
      if (connector !== undefined) {
        writeOut(input.io, connectorNotSavedHere(connector, input.io.env));
        return;
      }
      const receipt = buildChatConnectionGuideReceipt({
        invokedAs: slashToken(line.trim()) ?? "/connect",
        target: parsed.target,
        ...(input.localSnapshot !== undefined ? { localSnapshot: input.localSnapshot } : {}),
        ...(input.getLastWorkflowReceipt !== undefined
          ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) }
          : {})
      });
      writeOut(input.io, formatChatConnectionGuideReceipt(receipt, parsed.json));
    }
  };
}

/** The answer to `/connect <id>` in a line-mode chat: what is saved, and where the command works. */
function connectorNotSavedHere(connector: ConnectorCatalogEntry, env: NodeJS.ProcessEnv = process.env): string {
  const saved = listConnectors("user", { env }).some(({ id, connected }) => id === connector.id && connected);
  return [
    "",
    `  ${connector.label} (${connector.id}): ${saved ? savedConnectorState(connector, env) : "not saved yet"}`,
    ...(saved
      ? ["    See its state: /mcp list"]
      : [`    This chat cannot save a connector. Type /connect ${connector.id} in the full-screen chat: omega chat without --no-tui.`]),
    "    Nothing was changed by this command.",
    ""
  ].join("\n");
}

export function buildChatConnectionGuideReceipt(input: {
  readonly invokedAs?: string;
  readonly target?: string;
  readonly localSnapshot?: ChatConnectionLocalSnapshot;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): ChatConnectionGuideReceipt {
  const target = normalizeTarget(input.target ?? "");
  const inferredKind = inferConnectionTargetKind(target.normalized);
  const routes = inferredKind === "overview"
    ? CONNECTION_ROUTES
    : CONNECTION_ROUTES.filter((route) => route.id === inferredKind);
  const statusCard = buildConnectionStatusCard(inferredKind);
  const nextBestAction = buildConnectionNextBestAction(inferredKind);
  const next = buildConnectionNextCommands(inferredKind, routes, nextBestAction);
  const setup = buildConnectionSetupSummary(inferredKind, routes, next);
  return {
    protocol: CHAT_CONNECTION_GUIDE_PROTOCOL,
    command: "/connect",
    aliases: ["/connections", "/messaging"],
    source: "chat-connection-surface",
    invokedAs: input.invokedAs ?? "/connect",
    status: "receipt-only",
    target: {
      ...(target.raw.length > 0 ? { raw: target.raw } : {}),
      normalized: target.normalized,
      inferredKind
    },
    ...(input.localSnapshot !== undefined ? { localSnapshot: input.localSnapshot } : {}),
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    statusCard,
    setup,
    messagingHandoff: buildMessagingHandoffPath(),
    routes,
    nextBestAction,
    next,
    safety: {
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
    }
  };
}

export function formatChatConnectionGuideReceipt(
  receipt: ChatConnectionGuideReceipt,
  json: boolean
): string {
  if (json) {
    return `${JSON.stringify({ connect: receipt })}\n`;
  }
  // Human view: plain state + one next action per area. Every protocol/boundary/audit field stays
  // in --json only — a person asking "is this thing connected?" gets an answer, not a release audit.
  const rowLines = receipt.routes.map((route) => `    ${connectionRouteHumanLine(route)}`);
  return [
    "",
    "  Connections",
    ...rowLines,
    `    Next: ${receipt.nextBestAction.command}`,
    "    Nothing was changed by this command. Details: /connect --json",
    ""
  ].join("\n");
}

/** One plain-words status row per connection area (label: state — action). */
function connectionRouteHumanLine(route: ChatConnectionGuideRoute): string {
  switch (route.id) {
    case "setup":
      return "Setup: ready to check — /setup verify --json confirms it";
    case "apps":
      return "Apps & tools: see what's installed with /apps";
    case "messaging":
      return "Messaging apps: not set up — /copy-context prepares text you can paste anywhere";
    case "notifications":
      return "Notifications: not checked yet — /notifications shows how Omega can alert you";
    case "remote":
      return "Remote & mobile: not set up — /remote-control explains the options";
  }
}

export function formatMessagingLiveDeliveryBoundary(boundary: ChatMessagingHandoffPath["liveDeliveryBoundary"]): string {
  return `${boundary.defaultDelivery}; live setup=${boundary.liveDeliverySetup}; provider setup=${boundary.providerSpecificSetup}; backend=${boundary.backendIntegration}; backend delivery=${boundary.backendDelivery}; cloud=${boundary.cloudDelivery}`;
}

export function formatHiddenBackendBoundaryAudit(audit: ChatHiddenBackendBoundaryAudit): string {
  return `${audit.protocol}; ${audit.status}; default=${audit.defaultDelivery}; live=${audit.liveDelivery}; backend=${audit.backendRequiredDelivery}; hidden=${audit.hiddenHumanCommands.length}; safe=${audit.safeLocalAlternatives.join(" | ")}`;
}

function parseConnectionCommand(
  input: Pick<ConnectionSlashCommandInput, "json">,
  line: string
): ParsedConnectionCommand {
  const args = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(args);
  return {
    json: input.json || control.json,
    target: control.bodyArgs.join(" ").trim()
  };
}

function parseJsonControlArgs(args: readonly string[]): {
  readonly json: boolean;
  readonly bodyArgs: readonly string[];
} {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}

function normalizeTarget(raw: string): { readonly raw: string; readonly normalized: string } {
  const normalizedRaw = raw.replace(/\s+/g, " ").trim();
  return {
    raw: normalizedRaw,
    normalized: normalizedRaw.length > 0 ? normalizedRaw.toLowerCase() : "overview"
  };
}

function inferConnectionTargetKind(normalized: string): ChatConnectionTargetKind {
  if (/\bsetup\b|\bonboard|\bstart\b|\bfirst\b/.test(normalized)) {
    return "setup";
  }
  if (/\bslack\b|\bmessage\b|\bmessaging\b|\bchat app\b/.test(normalized)) {
    return "messaging";
  }
  if (/\bnotify\b|\bnotification\b|\bnotifications\b|\bwatch\b/.test(normalized)) {
    return "notifications";
  }
  if (/\bremote\b|\bmobile\b|\bios\b|\bandroid\b|\bcontrol\b/.test(normalized)) {
    return "remote";
  }
  if (/\bapp\b|\bapps\b|\bintegration\b|\bplugin\b|\bplugins\b/.test(normalized)) {
    return "apps";
  }
  return "overview";
}

function buildConnectionStatusCard(inferredKind: ChatConnectionTargetKind): ChatConnectionStatusCard {
  const selectedRoute = inferredKind === "overview"
    ? undefined
    : CONNECTION_ROUTES.find((route) => route.id === inferredKind);
  return {
    title: "Connection status",
    state: "local-snapshot",
    connectionState: inferredKind === "overview" ? "mixed" : selectedRoute?.connectionState ?? "next-action",
    checksRun: false,
    selected: inferredKind === "overview" ? null : inferredKind,
    summary: "receipt-only local guide; no provider checks, browser auth, network, shell, secrets, or model turn were started",
    receiptOnly: true,
    checks: CONNECTION_ROUTES.map((route) => ({
      id: route.id,
      label: route.label,
      status: inferredKind === route.id ? "selected" : "available",
      connectionState: route.connectionState,
      setupStatus: route.setupStatus,
      detail: route.statusLine,
      affordance: route.affordance,
      checkCommand: route.checkCommand,
      nextCommand: route.nextBestCommand,
      executesInReceipt: false
    }))
  };
}

function buildConnectionNextBestAction(inferredKind: ChatConnectionTargetKind): ChatConnectionNextBestAction {
  const fallbackRoute = firstConnectionRoute();
  const route = inferredKind === "overview"
    ? fallbackRoute
    : CONNECTION_ROUTES.find((candidate) => candidate.id === inferredKind) ?? fallbackRoute;
  return {
    target: route.id,
    label: route.label,
    connectionState: "next-action",
    command: route.nextBestCommand,
    reason: inferredKind === "overview"
      ? "Verify local setup before messaging, apps, notification, or remote routing."
      : route.nextBestReason,
    setupStatus: route.setupStatus,
    executesInReceipt: false
  };
}

function buildConnectionSetupSummary(
  inferredKind: ChatConnectionTargetKind,
  routes: readonly ChatConnectionGuideRoute[],
  nextCommands: readonly string[]
): ChatConnectionSetupSummary {
  if (inferredKind === "overview") {
    return {
      target: "overview",
      status: "mixed",
      connectionState: "mixed",
      detail: "terminal handoff is available; messaging, notifications, and remote control require explicit setup commands",
      nextCommands,
      receiptOnly: true
    };
  }
  const route = routes[0] ?? firstConnectionRoute();
  return {
    target: route.id,
    status: route.setupStatus,
    connectionState: route.connectionState,
    detail: `${route.statusLine}; ${route.affordance}`,
    nextCommands,
    receiptOnly: true
  };
}

export function buildMessagingHandoffPath(): ChatMessagingHandoffPath {
  return {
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
    backendBoundaryAudit: buildHiddenBackendBoundaryAudit(),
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
  };
}

function buildHiddenBackendBoundaryAudit(): ChatHiddenBackendBoundaryAudit {
  return {
    protocol: CHAT_HIDDEN_BACKEND_BOUNDARY_AUDIT_PROTOCOL,
    source: "messaging-handoff-path",
    releasePath: CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS,
    defaultDelivery: "manual-paste",
    liveDelivery: "external-setup-required",
    backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup",
    status: "release-safe",
    hiddenByDefault: true,
    safeLocalAlternatives: [
      ...CHAT_COMMAND_BACKEND_SAFE_LOCAL_ALTERNATIVES,
      "/connect --json"
    ],
    explicitReceiptCommands: [
      "/connect --json",
      "/channels --json",
      "/notifications --json",
      "/realtime --json",
      "/realtime notifications --once --json"
    ],
    hiddenHumanCommands: CHAT_HIDDEN_BACKEND_AUDIT_COMMANDS,
    blockedEffects: {
      startsOAuth: false,
      opensBrowser: false,
      startsServer: false,
      cloudProvisioning: false,
      backendDelivery: false,
      liveNetworkByDefault: false,
      readsSecrets: false,
      writesWorkspace: false,
      modelTurn: false
    },
    features: [
      {
        id: "live-messaging-delivery",
        defaultVisibility: "manual-only",
        releaseDisposition: "manual-handoff",
        defaultCommand: "/copy-context --json",
        visibleInDefaultHumanOutput: false,
        requiresExplicitCommand: true,
        detail: "Default release path packages manual-paste context; no live delivery is attempted."
      },
      {
        id: "cloud-routing",
        defaultVisibility: "hidden",
        releaseDisposition: "hidden-until-explicit-receipt",
        defaultCommand: "/connect --json",
        visibleInDefaultHumanOutput: false,
        requiresExplicitCommand: true,
        detail: "Cloud routing is not provisioned by chat and stays out of default human commands."
      },
      {
        id: "browser-auth",
        defaultVisibility: "hidden",
        releaseDisposition: "hidden-until-explicit-receipt",
        defaultCommand: "/login --json",
        visibleInDefaultHumanOutput: false,
        requiresExplicitCommand: true,
        detail: "OAuth or browser auth is never started by connection, channel, or notification receipts."
      },
      {
        id: "provider-webhook",
        defaultVisibility: "hidden",
        releaseDisposition: "hidden-until-explicit-receipt",
        defaultCommand: "/connect --json",
        visibleInDefaultHumanOutput: false,
        requiresExplicitCommand: true,
        detail: "Provider webhook setup remains external to release-v1 terminal chat."
      },
      {
        id: "remote-control",
        defaultVisibility: "receipt-only",
        releaseDisposition: "hidden-until-explicit-receipt",
        defaultCommand: "/remote-control --json",
        visibleInDefaultHumanOutput: false,
        requiresExplicitCommand: true,
        detail: "Remote control is inspectable only as a receipt; no control plane is opened."
      },
      {
        id: "realtime-live-probe",
        defaultVisibility: "receipt-only",
        releaseDisposition: "explicit-live-only",
        defaultCommand: "/realtime --json",
        visibleInDefaultHumanOutput: false,
        requiresExplicitCommand: true,
        detail: "Realtime live network probes require explicit --live or --probe; defaults are local receipts."
      }
    ],
    safety: {
      deterministic: true,
      receiptOnly: true,
      commandsNotExecuted: true,
      localTerminalOnly: true,
      noCloudImplementation: true,
      noBackendProvisioning: true,
      noImplicitLiveNetwork: true
    }
  };
}

function firstConnectionRoute(): ChatConnectionGuideRoute {
  const route = CONNECTION_ROUTES[0];
  if (route === undefined) {
    throw new Error("Connection routes are not configured.");
  }
  return route;
}

function buildConnectionNextCommands(
  inferredKind: ChatConnectionTargetKind,
  routes: readonly ChatConnectionGuideRoute[],
  nextBestAction: ChatConnectionNextBestAction
): readonly string[] {
  if (inferredKind === "overview") {
    return dedupeCommands([
      nextBestAction.command,
      "/connect setup --json",
      "/copy-context --json",
      "/handoff --json"
    ]);
  }
  return dedupeCommands([nextBestAction.command, ...(routes[0]?.commands ?? ["/connect --json"])]);
}

function dedupeCommands(commands: readonly string[]): readonly string[] {
  return [...new Set(commands)];
}

const CONNECTION_ROUTES: readonly ChatConnectionGuideRoute[] = [
  {
    id: "setup",
    label: "Setup and onboarding",
    connectionState: "connected",
    setupStatus: "ready",
    purpose: "finish first-run setup and expose the exact next setup action",
    checkCommand: "/setup verify --json",
    nextBestCommand: "/setup verify --json",
    nextBestReason: "Confirm setup posture before connecting messaging or external integrations.",
    statusLine: "setup verification is available; no setup check was run",
    affordance: "first-run verification and progress receipts",
    commands: ["/setup wizard", "/onboarding --json", "/setup progress --json", "/setup verify --json"],
    hiddenLegacyCommands: [],
    externalSteps: [],
    executesInReceipt: false
  },
  {
    id: "apps",
    label: "Apps and integrations",
    connectionState: "next-action",
    setupStatus: "external-approval",
    purpose: "inspect app, plugin, skill, hook, and IDE posture from chat",
    checkCommand: "/apps --json",
    nextBestCommand: "/apps --json",
    nextBestReason: "Inspect installed apps and integration posture before changing provider-side setup.",
    statusLine: "app and integration inspection is available; no app check was run",
    affordance: "provider-neutral app, plugin, skill, hook, and IDE posture",
    commands: ["/apps --json", "/plugins --json", "/skills --json", "/hooks --json", "/ide --json"],
    hiddenLegacyCommands: [],
    externalSteps: ["complete external provider approval outside this terminal when required"],
    executesInReceipt: false
  },
  {
    id: "messaging",
    label: "Messaging setup",
    connectionState: "disconnected",
    setupStatus: "setup-required",
    purpose: "route messaging handoff without starting live delivery or mutating a workspace from chat",
    checkCommand: "/channels --json",
    nextBestCommand: "/copy-context --json",
    nextBestReason: "Create a receipt-only handoff package for manual paste while live provider setup stays outside chat.",
    statusLine: "live messaging delivery is not enabled by this receipt; manual handoff is available",
    affordance: "copy context, handoff receipt, channel status, notification posture, and connect guide",
    commands: CHAT_MANUAL_HANDOFF_COMMANDS,
    hiddenLegacyCommands: [],
    externalSteps: ["complete provider setup outside chat only when live delivery is required"],
    executesInReceipt: false
  },
  {
    id: "notifications",
    label: "Notifications",
    connectionState: "next-action",
    setupStatus: "setup-required",
    purpose: "prove notification receipt posture and show the watcher command",
    checkCommand: "/realtime notifications --once --json",
    nextBestCommand: "/realtime notifications --once --json",
    nextBestReason: "Run the one-shot notification receipt before starting any persistent watcher.",
    statusLine: "notification receipt check is available; no notification check was run",
    affordance: "one-shot notification receipt before a persistent watcher",
    commands: ["/realtime notifications --once --json", "/realtime --json", "/framework --json"],
    hiddenLegacyCommands: [],
    externalSteps: ["use omega permissions watch --notify when a persistent watcher is desired"],
    executesInReceipt: false
  },
  {
    id: "remote",
    label: "Remote, mobile, and control",
    connectionState: "disconnected",
    setupStatus: "setup-required",
    purpose: "inspect remote-control, realtime attach, mobile handoff, and session routes",
    checkCommand: "/remote-control --json",
    nextBestCommand: "/remote-control --json",
    nextBestReason: "Inspect remote-control posture before using a separate mobile or remote-control surface.",
    statusLine: "remote-control posture is available; no remote check was run",
    affordance: "remote-control posture, realtime attach, mobile handoff, and session routes",
    commands: ["/remote-control --json", "/realtime --json", "/mobile --json", "/sessions --json"],
    hiddenLegacyCommands: [],
    externalSteps: ["use a separate mobile or remote-control surface outside chat only when needed"],
    executesInReceipt: false
  }
];
