import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatHomeState } from "./home-surface.js";
import { CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS } from "./command-center.js";
import { isMaintainerCommandHidden, offeredCommandLine, offeredCommandText } from "./command-retirement.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import {
  buildChatLiveTerminalUxReceipt,
  type ChatLiveTerminalUxReceipt
} from "./live-terminal-ux.js";
import {
  buildChatOrganismCockpit,
  formatChatOrganismCockpit,
  type ChatOrganismCockpit,
} from "./organism-cockpit.js";
import {
  emptyChatActiveTurnQueueSnapshot,
  formatChatActiveTurnQueueChip,
  formatChatActiveTurnQueueStatusChip,
  resolveChatActiveTurnQueueDisplayStatus,
  type ChatActiveTurnQueueSnapshot
} from "./active-turn-command-queue.js";
import {
  buildChatReleasePriorityPlan,
  formatChatReleasePriorityPath,
  type ChatReleasePriorityPlan
} from "./release-priority.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary,
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_NEXT_ALIASES
} from "./setup-wizard.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

const NOW_PROTOCOL = "omega-chat-now/v0";
const NOW_TERMINAL_RECEIPT_PROTOCOL = "omega-chat-now-terminal-receipt/v0";
const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

export const NOW_ALIASES = ["/today", "/next-step", "/cockpit"] as const;
const NOW_FIRST_RUN_ONBOARDING_PATH = [
  "/home",
  "/instructions --json",
  "/onboarding --json",
  "/setup next --json",
  "/setup questions --json",
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  "/setup verify --json",
  "/terminal-setup --json"
] as const;
const NOW_FIRST_RUN_COMMAND_HUB = [
  "/instructions --json",
  "/onboarding --json",
  "/setup questions --json",
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  "/setup verify --json",
  "/terminal-setup --json",
  "/setup wizard"
] as const;

export interface NowSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getHome: () => ChatHomeState;
  readonly getAssistantText: () => string;
  readonly getEditCount: () => number;
  readonly getQueueSnapshot?: () => ChatActiveTurnQueueSnapshot;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatNowReceipt {
  readonly protocol: typeof NOW_PROTOCOL;
  readonly command: "/now";
  readonly aliases: typeof NOW_ALIASES;
  readonly source: "chat-now-surface";
  readonly invokedAs: string;
  readonly generatedAt: string;
  readonly release: {
    readonly phase: "M-1.R0";
    readonly target: "ship-today";
    readonly scope: "terminal-chat-layer";
    readonly backendBoundariesHidden: true;
  };
  readonly session: {
    readonly id: string;
    readonly projectId: string;
    readonly workspace: string;
    readonly model: string;
    readonly providerId: string;
    readonly setup: "configured" | "not-configured";
    readonly turns: number;
    readonly messages: number;
    readonly pinnedContexts: number;
    readonly backgroundTasks: number;
    readonly assistantAvailable: boolean;
    readonly editCount: number;
  };
  readonly nextCommand: string;
  readonly operatorLiveSummary: ChatNowOperatorLiveSummary;
  readonly queue: ChatActiveTurnQueueSnapshot;
  readonly organism: ChatOrganismCockpit;
  readonly workflow: ChatNowWorkflow;
  readonly priority: ChatReleasePriorityPlan;
  readonly liveTerminalUx: ChatLiveTerminalUxReceipt;
  readonly experience: ChatNowExperience;
  readonly terminalReceipt: ChatNowTerminalReceipt;
  readonly lanes: readonly ChatNowLane[];
  readonly sequence: readonly string[];
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly localChatLayerOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly opensBrowser: false;
    readonly startsOAuth: false;
    readonly modelTurn: false;
  };
}

export interface ChatNowWorkflow extends ChatWorkflowCockpitSummary {}

export interface ChatNowOperatorLiveSummary {
  readonly state: "idle" | "active";
  readonly activeTurn: {
    readonly visible: boolean;
    readonly command: "/activity --json";
    readonly statusline: ChatLiveTerminalUxReceipt["activeTurn"]["statusline"];
    readonly statusChip: string;
    readonly queueChip: string;
  };
  readonly queue: {
    readonly status: ChatNowTerminalReceipt["activeQueue"]["status"];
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
    readonly inspect: readonly string[];
  };
  readonly nextCommand: string;
  readonly noSideEffects: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly localChatLayerOnly: true;
    readonly backendDelivery: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatNowExperience {
  readonly headline: string;
  readonly releaseOrder: readonly ["onboarding", "live-terminal", "commands", "components", "handoff"];
  readonly loadingStatesVisible: true;
  readonly activeTurnQueueVisible: true;
  readonly onboardingPath: typeof NOW_FIRST_RUN_ONBOARDING_PATH;
  readonly commandHub: readonly ["/help", "/home", "/actions --json", "/quickstart", "/commands --json"];
  readonly messagingMode: "manual-handoff-receipt";
  readonly backendOnlyHidden: true;
}

export interface ChatNowTerminalReceipt {
  readonly protocol: typeof NOW_TERMINAL_RECEIPT_PROTOCOL;
  readonly posture: "release-first";
  readonly headline: string;
  readonly firstRunOnboarding: {
    readonly status: "required" | "complete";
    readonly command: string;
    readonly path: readonly string[];
    readonly proofCommand: "/setup verify --json";
    readonly reason: string;
  };
  readonly activeQueue: {
    readonly status: "idle" | "queued" | "active-empty" | "active-queued";
    readonly command: "/queue --json";
    readonly clearCommand: "/queue clear";
    readonly removeCommand: "/queue remove <id>";
    readonly statusChip: string;
    readonly queueChip: string;
    readonly totals: ChatActiveTurnQueueSnapshot["totals"];
    readonly policy: ChatActiveTurnQueueSnapshot["policy"];
    readonly items: readonly ChatNowQueuePreview[];
    readonly overflow: number;
    readonly reason: string;
  };
  readonly loadingStreaming: {
    readonly status: "visible";
    readonly activity: "idle" | "active";
    readonly command: "/activity --json";
    readonly statusCommand: "/status --json";
    readonly statusChip: string;
    readonly statusline: ChatLiveTerminalUxReceipt["activeTurn"]["statusline"];
    readonly queueChip: string;
    readonly queueTemplate: ChatLiveTerminalUxReceipt["activeTurn"]["queueChip"];
    readonly loadingStates: ChatLiveTerminalUxReceipt["loadingStates"];
    readonly terminalStates: ChatLiveTerminalUxReceipt["terminalStates"];
    readonly phaseSequence: ChatLiveTerminalUxReceipt["phaseSequence"];
    readonly streaming: ChatLiveTerminalUxReceipt["streaming"];
    readonly stopCommands: ChatLiveTerminalUxReceipt["stopCommands"];
    readonly recovery: ChatLiveTerminalUxReceipt["recovery"];
  };
  readonly operatorHints: {
    readonly loading: string;
    readonly active: string;
    readonly queue: string;
    readonly recovery: string;
    readonly commands: string;
    readonly handoff: string;
  };
  readonly commandHub: {
    readonly primary: readonly string[];
    readonly firstRun: readonly string[];
    readonly queue: readonly string[];
    readonly components: readonly string[];
    readonly inspect: readonly string[];
    readonly release: readonly string[];
    readonly handoff: readonly string[];
  };
  readonly messaging: {
    readonly status: "backend-dependent-hidden";
    readonly mode: "manual-handoff-receipt";
    readonly command: "/copy-context --json";
    readonly visibleAlternatives: readonly ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"];
    readonly hiddenReason: string;
    readonly backendCalls: false;
    readonly liveDeliveryChecked: false;
    readonly oauthStarted: false;
    readonly browserOpened: false;
    readonly network: false;
  };
  readonly releasePath: readonly string[];
  readonly determinism: {
    readonly source: "local-chat-state";
    readonly backendCalls: false;
    readonly runsShell: false;
    readonly liveNetwork: false;
    readonly writes: false;
    readonly modelTurn: false;
  };
}

export interface ChatNowQueuePreview {
  readonly id: number;
  readonly preview: string;
  readonly kind: ChatActiveTurnQueueSnapshot["items"][number]["kind"];
  readonly drain: ChatActiveTurnQueueSnapshot["items"][number]["drain"];
  readonly token?: string;
  readonly turnEffect?: string;
}

export interface ChatNowLane {
  readonly id: "queue" | "setup" | "context" | "live-terminal" | "components" | "actions" | "messaging" | "release" | "handoff";
  readonly label: string;
  readonly status: "next" | "ready" | "active" | "optional" | "proof" | "blocked" | "waiting";
  readonly command: string;
  readonly reason: string;
  readonly followUps: readonly string[];
}

export function createNowSlashCommand<Ctx>(
  input: NowSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/now",
    aliases: NOW_ALIASES,
    summary: "the model, the next step and the running work — /now --debug for the full state",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseNowArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatNowArgumentError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const receipt = buildChatNowReceipt({
        state: input.getHome(),
        invokedAs: parsed.token,
        assistantText: input.getAssistantText(),
        editCount: input.getEditCount(),
        queueSnapshot: input.getQueueSnapshot?.() ?? emptyChatActiveTurnQueueSnapshot(),
        ...(workflowReceipt !== undefined ? { workflowReceipt } : {})
      });
      // TUI-B09 (X19, audit FR-10): three lines by default; the full receipt is `/now --debug` (and `--json`).
      writeOut(input.io, parsed.json || parsed.debug ? formatChatNowReceipt(receipt, parsed.json) : formatChatNowSummary(receipt));
    }
  };
}

/**
 * TUI-B09 (X19, audit FR-10: at 80x24 /now printed 93 lines of release and internal state at first run). The
 * default `/now`: three lines, the model, the next step and the running work.
 *
 *     model    gemini-3.5-flash (vertex)
 *     next     type a task, or /help for commands
 *     running  nothing
 *
 * `/now --debug` prints the full receipt ({@link formatChatNowReceipt}).
 */
export function formatChatNowSummary(receipt: ChatNowReceipt): string {
  const { model, providerId } = receipt.session;
  const offline = providerId === "echo";
  const modelLine = offline
    ? "echo, the offline stand-in (no real model answers)"
    : providerId.length > 0 && providerId !== model ? `${model} (${providerId})` : model;
  const queued = receipt.queue.totals.queued;
  const tasks = receipt.session.backgroundTasks;
  const activeTurn = receipt.operatorLiveSummary.activeTurn.visible;
  const next = queued > 0
    ? `/queue — ${plural(queued, "message")} waiting for the current reply`
    : offline
      ? "/getstarted — connect a model, then type a task"
      : tasks > 0
        ? "/tasks — see how the background work is going"
        : "type a task, or /help for commands";
  const running = [
    ...(activeTurn ? ["a reply"] : []),
    ...(tasks > 0 ? [plural(tasks, "background task")] : []),
    ...(queued > 0 ? [`${plural(queued, "queued message")}`] : [])
  ];
  return [
    "",
    `  model    ${modelLine}`,
    `  next     ${next}`,
    `  running  ${running.length > 0 ? running.join(" · ") : "nothing"}`,
    ""
  ].join("\n");
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function buildChatNowReceipt(input: {
  readonly state: ChatHomeState;
  readonly invokedAs?: string;
  readonly assistantText: string;
  readonly editCount: number;
  readonly queueSnapshot?: ChatActiveTurnQueueSnapshot;
  readonly workflowReceipt?: ChatWorkflowTurnReceipt;
}): ChatNowReceipt {
  const assistantAvailable = input.assistantText.trim().length > 0;
  const editCount = Math.max(0, input.editCount);
  const queue = input.queueSnapshot ?? emptyChatActiveTurnQueueSnapshot();
  const lanes = buildNowLanes(input.state, assistantAvailable, editCount, queue);
  const nextCommand = resolveNowNextCommand(lanes);
  const sequence = buildNowSequence(input.state, nextCommand);
  const liveTerminalUx = buildChatLiveTerminalUxReceipt("/now --json");
  const experience = buildNowExperience(input.state, queue);
  const operatorLiveSummary = buildNowOperatorLiveSummary(queue, liveTerminalUx, nextCommand);
  const workflow = buildNowWorkflow(input.workflowReceipt);
  const organism = buildChatOrganismCockpit({
    sourceCommand: `${input.invokedAs ?? "/now"} --json`,
    setupConfigured: input.state.setupConfigured,
    backgroundTasks: input.state.backgroundTasks,
    pinnedContexts: input.state.pinnedContexts,
    ...(input.workflowReceipt !== undefined ? { workflowReceipt: input.workflowReceipt } : {}),
  });
  return {
    protocol: NOW_PROTOCOL,
    command: "/now",
    aliases: NOW_ALIASES,
    source: "chat-now-surface",
    invokedAs: input.invokedAs ?? "/now",
    generatedAt: new Date().toISOString(),
    release: {
      phase: "M-1.R0",
      target: "ship-today",
      scope: "terminal-chat-layer",
      backendBoundariesHidden: true
    },
    session: {
      id: input.state.sessionId,
      projectId: input.state.projectId,
      workspace: input.state.workspaceRoot,
      model: input.state.model,
      providerId: input.state.providerId,
      setup: input.state.setupConfigured ? "configured" : "not-configured",
      turns: input.state.userTurns,
      messages: input.state.historyMessages,
      pinnedContexts: input.state.pinnedContexts,
      backgroundTasks: input.state.backgroundTasks,
      assistantAvailable,
      editCount
    },
    nextCommand,
    operatorLiveSummary,
    queue,
    organism,
    workflow,
    priority: buildChatReleasePriorityPlan("/now --json"),
    liveTerminalUx,
    experience,
    terminalReceipt: buildNowTerminalReceipt({
      state: input.state,
      queue,
      liveTerminalUx,
      nextCommand,
      sequence,
      headline: experience.headline
    }),
    lanes,
    sequence,
    next: uniqueCommands([
      nextCommand,
      "/home",
      "/quickstart",
      "/activity --json",
      ...CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
      ...CHAT_FRAMEWORK_ORGAN_COMMANDS,
      workflow.inspect,
      "/actions --json",
      "/release checklist --json",
      "/copy-context --json",
      "/handoff --json"
    ]),
    safety: {
      receiptOnly: true,
      commandOnly: true,
      localChatLayerOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false,
      opensBrowser: false,
      startsOAuth: false,
      modelTurn: false
    }
  };
}

export function formatChatNowReceipt(receipt: ChatNowReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ now: receipt })}\n`;
  }
  const terminal = receipt.terminalReceipt;
  const live = receipt.operatorLiveSummary;
  // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the full state names no maintainer command: the next step, the hub,
  // parts, hint and sequence lines and the lanes leave them out (and the organs line, formatChatOrganismCockpit).
  // --json keeps every field.
  const next = offeredNowNextCommand(receipt.nextCommand);
  const hintPrefix = `next ${receipt.nextCommand}`;
  const hintRest = terminal.operatorHints.commands.slice(hintPrefix.length);
  // When the next step was replaced (`/actions --json`), the hint does not list the replacement a second time.
  const hint = terminal.operatorHints.commands.startsWith(hintPrefix)
    ? `next ${next}${next === receipt.nextCommand ? hintRest : hintRest.split(" | ").filter((part) => part !== next).join(" | ")}`
    : terminal.operatorHints.commands;
  return [
    "",
    "  now:",
    `    next     ${next}`,
    `    release  ${receipt.release.phase} ${receipt.release.target} | ${receipt.release.scope}`,
    `    session  ${receipt.session.id} | setup=${receipt.session.setup} | context=${receipt.session.pinnedContexts} | tasks=${receipt.session.backgroundTasks} | queued=${receipt.queue.totals.queued}`,
    `    live     state=${live.state} active=${live.activeTurn.visible ? "yes" : "no"} next=${offeredNowNextCommand(live.nextCommand)} | ${live.activeTurn.statusChip} ${live.activeTurn.queueChip} | queue=${live.queue.status} total=${live.queue.totals.queued} | recovery=${live.recovery.preview} then ${live.recovery.run} | no side effects`,
    `    onboard ${terminal.firstRunOnboarding.status.padEnd(8)} ${terminal.firstRunOnboarding.command} - ${terminal.firstRunOnboarding.reason}`,
    `    terminal ${terminal.operatorHints.active}`,
    "    organism:",
    ...formatNowOrganismCockpit(receipt.organism),
    `    workflow ${formatNowWorkflowSummary(receipt.workflow)}`,
    `    loading  ${terminal.operatorHints.loading}`,
    `    queue    ${terminal.operatorHints.queue}`,
    `    recover  ${terminal.operatorHints.recovery}`,
    ...offeredCommandLine("    hub      ", terminal.commandHub.primary, " | "),
    ...offeredCommandLine("    parts    ", terminal.commandHub.components, " | "),
    `    priority ${formatChatReleasePriorityPath(receipt.priority, "  ->  ")}`,
    `    user ux  ${receipt.experience.headline}`,
    ...offeredCommandText("    hint     ", hint, " | "),
    `    policy   ${formatNowQueuePolicy(receipt.liveTerminalUx)}`,
    `    handoff  ${terminal.operatorHints.handoff}`,
    `    message  ${terminal.messaging.status} | ${receipt.experience.messagingMode}; backend-only delivery hidden | backend calls=${terminal.messaging.backendCalls} | use ${terminal.messaging.visibleAlternatives[0]}`,
    "    lanes:",
    ...receipt.lanes.filter((lane) => !isMaintainerCommandHidden(lane.command)).map((lane) =>
      `      ${lane.status.padEnd(8)} ${lane.label.padEnd(13)} ${lane.command} - ${lane.reason}`
    ),
    ...offeredCommandLine("    sequence ", receipt.sequence, "  ->  "),
    "    receipt  release-first | deterministic local chat state | no backend calls",
    "    receipt  no model turn | no shell | no network | no writes | no OAuth/browser",
    "    boundary backend-only delivery stays hidden; use local/manual handoff receipts",
    "  Search: /help now",
    ""
  ].join("\n");
}

/**
 * OT-FIX-TUI-1-c: the next step `/now --debug` prints. Once every lane is ready the receipt's next step is
 * `/release checklist --json`, a maintainer command; without OMEGA_MAINTAINER=1 the view points at `/actions --json`.
 */
function offeredNowNextCommand(command: string): string {
  return isMaintainerCommandHidden(command) ? "/actions --json" : command;
}

function buildNowWorkflow(receipt: ChatWorkflowTurnReceipt | undefined): ChatNowWorkflow {
  return buildWorkflowCockpitSummary(receipt);
}

function formatNowOrganismCockpit(cockpit: ChatOrganismCockpit): readonly string[] {
  return formatChatOrganismCockpit(cockpit).map((line) => `      ${line}`);
}

function formatNowWorkflowSummary(workflow: ChatNowWorkflow): string {
  return formatWorkflowCockpitSummary(workflow);
}

function buildNowOperatorLiveSummary(
  queue: ChatActiveTurnQueueSnapshot,
  liveTerminalUx: ChatLiveTerminalUxReceipt,
  nextCommand: string
): ChatNowOperatorLiveSummary {
  const nextItem = queue.items[0];
  const statusChip = formatChatActiveTurnQueueStatusChip(queue);
  const queueChip = formatChatActiveTurnQueueChip(queue);
  return {
    state: queue.activeTurn || queue.totals.queued > 0 ? "active" : "idle",
    activeTurn: {
      visible: queue.activeTurn,
      command: liveTerminalUx.activityCommand,
      statusline: liveTerminalUx.activeTurn.statusline,
      statusChip,
      queueChip
    },
    queue: {
      status: resolveNowQueueReceiptStatus(queue),
      command: "/queue --json",
      statusChip,
      queueChip,
      totals: queue.totals,
      nextItem: nextItem === undefined ? null : `#${nextItem.id} ${nextItem.kind}/${nextItem.drain} ${nextItem.preview}`
    },
    recovery: {
      preview: liveTerminalUx.recovery.previewCommand,
      run: liveTerminalUx.recovery.modelTurnCommand,
      stop: liveTerminalUx.stopCommands,
      inspect: liveTerminalUx.recovery.inspect
    },
    nextCommand,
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
  };
}

function buildNowExperience(
  state: ChatHomeState,
  queue: ChatActiveTurnQueueSnapshot
): ChatNowExperience {
  return {
    headline: resolveNowExperienceHeadline(state, queue),
    releaseOrder: ["onboarding", "live-terminal", "commands", "components", "handoff"],
    loadingStatesVisible: true,
    activeTurnQueueVisible: true,
    onboardingPath: NOW_FIRST_RUN_ONBOARDING_PATH,
    commandHub: ["/help", "/home", "/actions --json", "/quickstart", "/commands --json"],
    messagingMode: "manual-handoff-receipt",
    backendOnlyHidden: true
  };
}

function buildNowTerminalReceipt(input: {
  readonly state: ChatHomeState;
  readonly queue: ChatActiveTurnQueueSnapshot;
  readonly liveTerminalUx: ChatLiveTerminalUxReceipt;
  readonly nextCommand: string;
  readonly sequence: readonly string[];
  readonly headline: string;
}): ChatNowTerminalReceipt {
  const setupReady = input.state.setupConfigured;
  const statusChip = formatChatActiveTurnQueueStatusChip(input.queue);
  const queueChip = formatChatActiveTurnQueueChip(input.queue);
  return {
    protocol: NOW_TERMINAL_RECEIPT_PROTOCOL,
    posture: "release-first",
    headline: input.headline,
    firstRunOnboarding: {
      status: setupReady ? "complete" : "required",
      command: setupReady ? "/setup verify --json" : CHAT_SETUP_NEXT_ALIASES[0],
      path: NOW_FIRST_RUN_ONBOARDING_PATH,
      proofCommand: "/setup verify --json",
      reason: setupReady
        ? "first-run setup is complete; keep the local setup proof visible"
        : "first-run onboarding is the release gate before model work, OAuth, or app delivery"
    },
    activeQueue: {
      status: resolveNowQueueReceiptStatus(input.queue),
      command: "/queue --json",
      clearCommand: "/queue clear",
      removeCommand: "/queue remove <id>",
      statusChip,
      queueChip,
      totals: input.queue.totals,
      policy: input.queue.policy,
      items: previewNowQueueItems(input.queue),
      overflow: Math.max(0, input.queue.items.length - 5),
      reason: input.queue.totals.queued > 0
        ? "queued active-turn input is surfaced before setup, release proof, or new prompts"
        : "no active-turn input is waiting; the queue command stays visible for inspection"
    },
    loadingStreaming: {
      status: "visible",
      activity: input.queue.activeTurn || input.state.backgroundTasks > 0 ? "active" : "idle",
      command: input.liveTerminalUx.activityCommand,
      statusCommand: input.liveTerminalUx.statusCommand,
      statusChip,
      statusline: input.liveTerminalUx.activeTurn.statusline,
      queueChip,
      queueTemplate: input.liveTerminalUx.activeTurn.queueChip,
      loadingStates: input.liveTerminalUx.loadingStates,
      terminalStates: input.liveTerminalUx.terminalStates,
      phaseSequence: input.liveTerminalUx.phaseSequence,
      streaming: input.liveTerminalUx.streaming,
      stopCommands: input.liveTerminalUx.stopCommands,
      recovery: input.liveTerminalUx.recovery
    },
    operatorHints: buildNowOperatorHints({
      queue: input.queue,
      liveTerminalUx: input.liveTerminalUx,
      nextCommand: input.nextCommand
    }),
    commandHub: {
      primary: uniqueCommands([
        input.nextCommand,
        "/home",
        "/quickstart",
        "/activity --json",
        "/actions --json",
        "/commands --json"
      ]),
      firstRun: NOW_FIRST_RUN_COMMAND_HUB,
      queue: ["/queue --json", "/queue clear", "/queue remove <id>", "/activity --json"],
      components: CHAT_FRAMEWORK_ORGAN_COMMANDS,
      inspect: ["/home", "/status --json", "/activity --json", "/components --json", "/actions --json"],
      release: [...CHAT_FRAMEWORK_ORGAN_COMMANDS, "/release checklist --json", "/release evidence --json", "/release package --json"],
      handoff: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
    },
    messaging: {
      status: "backend-dependent-hidden",
      mode: "manual-handoff-receipt",
      command: "/copy-context --json",
      visibleAlternatives: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"],
      hiddenReason: "live app delivery, inbox state, OAuth, and browser launch are backend-dependent and are not checked by /now",
      backendCalls: false,
      liveDeliveryChecked: false,
      oauthStarted: false,
      browserOpened: false,
      network: false
    },
    releasePath: input.sequence,
    determinism: {
      source: "local-chat-state",
      backendCalls: false,
      runsShell: false,
      liveNetwork: false,
      writes: false,
      modelTurn: false
    }
  };
}

function buildNowOperatorHints(input: {
  readonly queue: ChatActiveTurnQueueSnapshot;
  readonly liveTerminalUx: ChatLiveTerminalUxReceipt;
  readonly nextCommand: string;
}): ChatNowTerminalReceipt["operatorHints"] {
  const queueStatus = resolveNowQueueReceiptStatus(input.queue);
  const totals = input.queue.totals;
  const activity = input.queue.activeTurn ? "active=yes" : "active=no";
  const statusChip = formatChatActiveTurnQueueStatusChip(input.queue);
  const queueChip = formatChatActiveTurnQueueChip(input.queue);
  return {
    loading: [
      input.liveTerminalUx.loadingStates.join(" -> "),
      `terminal ${input.liveTerminalUx.terminalStates.join(" -> ")}`,
      `final ${input.liveTerminalUx.streaming.finalRender}`
    ].join(" | "),
    active: [
      input.queue.activeTurn ? "active turn visible" : "idle snapshot",
      activity,
      statusChip,
      `statusline ${input.liveTerminalUx.activeTurn.statusline}`,
      `chip ${queueChip}`,
      `inspect ${input.liveTerminalUx.activityCommand}`
    ].join(" | "),
    queue: [
      `${statusChip} ${queueChip} ${queueStatus} total=${totals.queued} next=${totals.nextTurnInputs} after=${totals.afterTurnCommands} loop=${totals.loopCommands}`,
      `inspect /queue --json`,
      `clear /queue clear`,
      `remove /queue remove <id>`
    ].join(" | "),
    recovery: [
      `preview ${input.liveTerminalUx.recovery.previewCommand}`,
      `run ${input.liveTerminalUx.recovery.modelTurnCommand}`,
      `stop ${input.liveTerminalUx.stopCommands.join(" | ")}`,
      `inspect ${input.liveTerminalUx.recovery.inspect.join(" | ")}`
    ].join(" | "),
    commands: `next ${input.nextCommand} | /components --json | /help now | /commands --json | /actions --json`,
    handoff: "manual receipt only | /copy-context --json | /handoff --json | no backend delivery check"
  };
}

function formatNowQueuePolicy(receipt: ChatLiveTerminalUxReceipt): string {
  return [
    `command-only slash ${receipt.activeTurn.commandOnlySlash.replace(/-/g, " ")}`,
    `prompts ${receipt.activeTurn.promptText.replace(/-/g, " ")}`,
    `stop/cancel ${receipt.activeTurn.stopCancel.replace(/-/g, " ")}`,
    "no shell/network/model turn"
  ].join("; ");
}

function resolveNowQueueReceiptStatus(queue: ChatActiveTurnQueueSnapshot): ChatNowTerminalReceipt["activeQueue"]["status"] {
  return resolveChatActiveTurnQueueDisplayStatus(queue);
}

function previewNowQueueItems(queue: ChatActiveTurnQueueSnapshot): readonly ChatNowQueuePreview[] {
  return queue.items.slice(0, 5).map((item) => ({
    id: item.id,
    preview: item.preview,
    kind: item.kind,
    drain: item.drain,
    ...(item.token === undefined ? {} : { token: item.token }),
    ...(item.turnEffect === undefined ? {} : { turnEffect: item.turnEffect })
  }));
}

function uniqueCommands(commands: readonly string[]): readonly string[] {
  return commands.filter((command, index) => commands.indexOf(command) === index);
}

function resolveNowExperienceHeadline(
  state: ChatHomeState,
  queue: ChatActiveTurnQueueSnapshot
): string {
  if (queue.totals.queued > 0) {
    return `clear or review ${queue.totals.queued} queued active-turn item${queue.totals.queued === 1 ? "" : "s"} before new work`;
  }
  if (!state.setupConfigured) {
    return "finish first-run onboarding before release proof";
  }
  if (state.pinnedContexts === 0) {
    return "pin project context before release proof";
  }
  if (state.backgroundTasks > 0) {
    return `watch ${state.backgroundTasks} active background task${state.backgroundTasks === 1 ? "" : "s"} in the live terminal lane`;
  }
  return "ready for release proof with visible loading, queue, commands, components, and handoff";
}

function buildNowLanes(
  state: ChatHomeState,
  assistantAvailable: boolean,
  editCount: number,
  queue: ChatActiveTurnQueueSnapshot
): readonly ChatNowLane[] {
  const setupReady = state.setupConfigured;
  const hasContext = state.pinnedContexts > 0;
  const hasActiveWork = state.backgroundTasks > 0;
  const hasQueuedInput = queue.totals.queued > 0;
  return [
    {
      id: "queue",
      label: "Queue",
      status: hasQueuedInput ? "next" : "ready",
      command: "/queue --json",
      reason: hasQueuedInput
        ? `${queue.totals.queued} queued active-turn item${queue.totals.queued === 1 ? "" : "s"} should be inspected before starting new work`
        : "active-turn queue is empty; inspect only when the terminal feels out of order",
      followUps: ["/queue clear", "/queue remove <id>", "/activity --json"]
    },
    {
      id: "setup",
      label: "Setup",
      status: setupReady ? "ready" : "next",
      command: setupReady ? "/setup verify --json" : CHAT_SETUP_NEXT_ALIASES[0],
      reason: setupReady ? "setup is configured; verify the local proof before release" : "open the first-run onboarding guide before choosing bootstrap, apply, or wizard",
      followUps: [CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "/setup progress --json", "/setup questions --json", "/setup wizard", "/setup smoke --json"]
    },
    {
      id: "context",
      label: "Context",
      status: hasContext ? "ready" : "next",
      command: hasContext ? "/context --json" : "/context next --json",
      reason: hasContext
        ? `${state.pinnedContexts} pinned context item${state.pinnedContexts === 1 ? "" : "s"} ready`
        : setupReady
          ? "release proof needs pinned project context; inspect what to pin before the first coding turn"
          : "inspect what to pin before the next coding turn",
      followUps: hasContext ? ["/copy-context --json", "/handoff --json"] : ["/add <path>", "/mention <path>", "/map --json"]
    },
    {
      id: "live-terminal",
      label: "Live terminal",
      status: hasActiveWork ? "active" : "ready",
      command: "/activity --json",
      reason: hasActiveWork ? `${state.backgroundTasks} active background task${state.backgroundTasks === 1 ? "" : "s"} need visible queue/recovery state` : "loading, queue, stop/cancel, and recovery policy are available",
      followUps: ["/terminal-setup --json", "/statusline on", "/tasks --json"]
    },
    {
      id: "components",
      label: "Components",
      status: "ready",
      command: "/components --json",
      reason: "memory, tools/MCP, realtime, society/tasks, permissions, and release routes are inspectable",
      followUps: CHAT_FRAMEWORK_ORGAN_COMMANDS.filter((command) => command !== "/components --json")
    },
    {
      id: "actions",
      label: "After turn",
      status: assistantAvailable || editCount > 0 ? "ready" : "waiting",
      command: "/actions --json",
      reason: assistantAvailable || editCount > 0 ? "copy, review, verify, and handoff actions are available" : "waiting for an assistant response or reviewed edits",
      followUps: ["/copy", "/last", "/diff --json", "/test [command]"]
    },
    {
      id: "messaging",
      label: "Messaging",
      status: "optional",
      command: "/copy-context --json",
      reason: "manual-paste handoff is available; live app delivery remains outside this release path",
      followUps: ["/handoff --json", "/channels --json", "/notifications --json"]
    },
    {
      id: "release",
      label: "Release",
      status: setupReady && hasContext ? "proof" : "blocked",
      command: setupReady
        ? hasContext ? "/release checklist --json" : "/context next --json"
        : CHAT_SETUP_NEXT_ALIASES[0],
      reason: setupReady
        ? hasContext
          ? "inspect same-day ship checklist and proof queue"
          : "release proof is blocked until project context is pinned"
        : "release proof is blocked until setup is completed",
      followUps: ["/release run --json", "/release evidence --json", "/release package --json"]
    },
    {
      id: "handoff",
      label: "Handoff",
      status: hasContext ? "proof" : "blocked",
      command: hasContext ? "/copy-context --json" : "/context next --json",
      reason: hasContext
        ? "package the current local state for another engineer or session"
        : "handoff proof needs pinned context or completed work first",
      followUps: ["/handoff --json", "/sessions --json", "/release notes --json"]
    }
  ];
}

function resolveNowNextCommand(lanes: readonly ChatNowLane[]): string {
  return lanes.find((lane) => lane.status === "next" || lane.status === "blocked")?.command
    ?? lanes.find((lane) => lane.status === "active")?.command
    ?? "/release checklist --json";
}

function buildNowSequence(state: ChatHomeState, nextCommand: string): readonly string[] {
  const setupCommand = state.setupConfigured ? "/setup verify --json" : CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND;
  return [
    nextCommand,
    "/queue --json",
    setupCommand,
    "/context next --json",
    "/activity --json",
    "/components --json",
    "/actions --json",
    "/release checklist --json",
    "/copy-context --json",
    "/handoff --json"
  ].filter((command, index, commands) => commands.indexOf(command) === index);
}

function parseNowArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly token: string; readonly json: boolean; readonly debug: boolean } | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean } {
  const token = slashToken(line) || "/now";
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const debug = args.includes("--debug");
  const extras = args.filter((arg) => arg !== "--json" && arg !== "--debug");
  if (extras.length === 0) {
    return { ok: true, token, json, debug };
  }
  return { ok: false, token, args: extras.join(" "), json };
}

function formatNowArgumentError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token,
    reason: "unexpected-arguments",
    args,
    detail: "/now accepts only --debug and --json",
    valid: ["/now", "/now --debug", "/now --json", "/today", "/next-step", "/cockpit"],
    examples: ["/now", "/now --json", "/today --json"],
    next: {
      help: "/help now",
      commandsJson: "/commands now --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /now accepts only --debug and --json.",
    `  Extra arguments: ${args}`,
    "  Try: /now",
    "  Search: /help now",
    ""
  ].join("\n");
}
