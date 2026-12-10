import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  CHAT_COMMAND_GUIDE_LOOP,
  CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
  displayChatCommandForHuman,
  formatChatStartWorkHumanOptions
} from "./command-center.js";
import { offeredChatCommands, offeredCommandLine } from "./command-retirement.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  buildChatLiveTerminalUxReceipt,
  type ChatLiveTerminalUxReceipt
} from "./live-terminal-ux.js";
import {
  buildChatReleasePriorityPlan,
  formatChatReleasePriorityPath,
  type ChatReleasePriorityPlan
} from "./release-priority.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const TURN_ACTIONS_PROTOCOL = "omega-chat-turn-actions/v0";
const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

export const TURN_ACTION_ALIASES = ["/shortcuts", "/after-turn"] as const;
export const POST_TURN_ACTION_COMMANDS = ["/copy", "/last", "/now --json", "/diff --json", "/test [command]", "/release checklist --json", "/handoff --json"] as const;
export const FIRST_RUN_ACTION_COMMANDS = uniqueTurnActionCommands([...CHAT_COMMAND_GUIDE_LOOP, ...CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS]);
const FIRST_RUN_SETUP_COMMANDS = CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS;
const FIRST_RUN_COMPONENT_COMMANDS = CHAT_FRAMEWORK_ORGAN_COMMANDS;
const FIRST_RUN_LIVE_COMMANDS = ["/activity --json", "/queue --json", "/status --json", "/now --json", "/terminal-setup --json"] as const;
const FIRST_RUN_COMMAND_GUIDE_COMMANDS = CHAT_COMMAND_GUIDE_LOOP;
const FIRST_RUN_CONTEXT_COMMANDS = ["/context next --json", "/add <path>", "/read-only <path>", "/copy-context --json"] as const;
const FIRST_RUN_MESSAGING_COMMANDS = CHAT_MANUAL_HANDOFF_COMMANDS;

export interface TurnActionsSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getAssistantText: () => string;
  readonly getEditCount: () => number;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatTurnActionsReceipt {
  readonly protocol: typeof TURN_ACTIONS_PROTOCOL;
  readonly command: "/actions";
  readonly aliases: typeof TURN_ACTION_ALIASES;
  readonly invokedAs: string;
  readonly generatedAt: string;
  readonly status: "ready" | "waiting-for-assistant";
  readonly mode: "first-run" | "post-turn";
  readonly assistant: {
    readonly available: boolean;
    readonly chars: number;
  };
  readonly edits: {
    readonly reviewable: boolean;
    readonly count: number;
  };
  readonly footer: {
    readonly command: "/actions";
    readonly text: string;
    readonly visibleIn: "interactive-human-output";
    readonly suppressedIn: readonly ["--json", "non-interactive-output"];
  };
  readonly availability: {
    readonly postTurnActionsAvailable: boolean;
    readonly reason?: "no-assistant-response-or-edits";
    readonly firstRunCommands: typeof FIRST_RUN_ACTION_COMMANDS;
  };
  readonly liveTerminalUx: ChatLiveTerminalUxReceipt;
  readonly operatorLiveSummary: ChatTurnActionsLiveSummary;
  readonly operatorHints: {
    readonly state: string;
    readonly loading: string;
    readonly queue: string;
    readonly recovery: string;
    readonly commandHints: readonly string[];
    readonly boundary: string;
  };
  readonly commandGuide: ChatTurnActionsCommandGuide;
  readonly priority: ChatReleasePriorityPlan;
  readonly groups: readonly ChatTurnActionGroup[];
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly readsFiles: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatTurnActionsLiveSummary {
  readonly state: "first-run-waiting" | "post-turn-ready";
  readonly activeTurn: {
    readonly visible: false;
    readonly status: "not-inspected";
    readonly command: "/activity --json";
    readonly reason: string;
  };
  readonly queue: {
    readonly status: "inspect-only";
    readonly command: "/queue --json";
    readonly policy: ChatLiveTerminalUxReceipt["queuePolicy"];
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

export interface ChatTurnActionsCommandGuide {
  readonly protocol: "omega-chat-actions-command-guide/v0";
  readonly status: "cohesive";
  readonly sourceCommand: "/actions --json";
  readonly releaseV1Priority: readonly string[];
  readonly guideLoop: typeof CHAT_COMMAND_GUIDE_LOOP;
  readonly humanGuideLoop: readonly string[];
  readonly firstRunPath: typeof CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS;
  readonly humanFirstRunPath: readonly string[];
  readonly shipPath: readonly ["/components --json", "/copy-context --json", "/release checklist --json", "/actions --json"];
  readonly humanShipPath: readonly string[];
  readonly startWork: readonly string[];
  readonly backendBoundary: {
    readonly defaultMessagingDelivery: "manual-paste";
    readonly backendHeavyFeatures: "hidden-from-actions";
    readonly safeLocalAlternatives: readonly ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"];
  };
  readonly safety: {
    readonly commandOnly: true;
    readonly receiptOnly: true;
    readonly localChatLayerOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatTurnActionGroup {
  readonly id: "setup" | "components" | "live" | "commands" | "context" | "messaging" | "capture" | "review" | "verify" | "handoff";
  readonly label: string;
  readonly commands: readonly string[];
  readonly when: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
}

export function createTurnActionsSlashCommand<Ctx>(
  input: TurnActionsSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/actions",
    aliases: TURN_ACTION_ALIASES,
    summary: "show after-turn copy, review, verify, and handoff shortcuts",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseTurnActionArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatTurnActionsArgumentError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const receipt = buildChatTurnActionsReceipt({
        invokedAs: parsed.token,
        assistantText: input.getAssistantText(),
        editCount: input.getEditCount(),
        ...(input.getLastWorkflowReceipt !== undefined
          ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) }
          : {})
      });
      writeOut(input.io, formatChatTurnActionsReceipt(receipt, parsed.json));
    }
  };
}

/**
 * The "Next: /copy | /last ..." footer. `offeredOnly` (OT-FIX-TUI-1-c) is for the footer a person reads after a turn
 * and under `/actions`: without OMEGA_MAINTAINER=1 it leaves out a maintainer command (`/release checklist`); the
 * receipts' `footer` fields keep the full one.
 */
export function formatPostTurnActionFooter(offeredOnly = false): string {
  return `Next: ${formatTurnActionCommandsForHuman(offeredOnly ? offeredChatCommands(POST_TURN_ACTION_COMMANDS) : POST_TURN_ACTION_COMMANDS)} | /actions`;
}

function formatFirstRunActionFooter(offeredOnly = false): string {
  return `Next: ${formatTurnActionCommandsForHuman(offeredOnly ? offeredChatCommands(FIRST_RUN_ACTION_COMMANDS) : FIRST_RUN_ACTION_COMMANDS)} | /actions`;
}

export function buildChatTurnActionsReceipt(input: {
  readonly invokedAs?: string;
  readonly assistantText: string;
  readonly editCount: number;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): ChatTurnActionsReceipt {
  const assistantChars = input.assistantText.trim().length > 0 ? input.assistantText.length : 0;
  const editCount = Math.max(0, input.editCount);
  const assistantAvailable = assistantChars > 0;
  const editsAvailable = editCount > 0;
  const firstRun = !assistantAvailable && !editsAvailable;
  const liveTerminalUx = buildChatLiveTerminalUxReceipt("/actions --json");
  const next = firstRun
    ? uniqueTurnActionCommands([
      ...FIRST_RUN_ACTION_COMMANDS,
      "/actions --json",
      "/help actions"
    ])
    : uniqueTurnActionCommands([
      ...POST_TURN_ACTION_COMMANDS,
      "/components --json",
      ...CHAT_COMMAND_GUIDE_LOOP,
      "/copy-context --json",
      "/help actions"
    ]);
  return {
    protocol: TURN_ACTIONS_PROTOCOL,
    command: "/actions",
    aliases: TURN_ACTION_ALIASES,
    invokedAs: input.invokedAs ?? "/actions",
    generatedAt: new Date().toISOString(),
    status: assistantAvailable || editsAvailable ? "ready" : "waiting-for-assistant",
    mode: firstRun ? "first-run" : "post-turn",
    assistant: {
      available: assistantAvailable,
      chars: assistantChars
    },
    edits: {
      reviewable: editsAvailable,
      count: editCount
    },
    footer: {
      command: "/actions",
      text: firstRun ? formatFirstRunActionFooter() : formatPostTurnActionFooter(),
      visibleIn: "interactive-human-output",
      suppressedIn: ["--json", "non-interactive-output"]
    },
    availability: {
      postTurnActionsAvailable: !firstRun,
      ...(firstRun ? { reason: "no-assistant-response-or-edits" as const } : {}),
      firstRunCommands: FIRST_RUN_ACTION_COMMANDS
    },
    liveTerminalUx,
    operatorLiveSummary: buildTurnActionsLiveSummary({
      firstRun,
      liveTerminalUx,
      nextCommand: next[0] ?? "/actions --json"
    }),
    operatorHints: buildTurnActionsOperatorHints({
      firstRun,
      assistantAvailable,
      editCount,
      liveTerminalUx
    }),
    commandGuide: buildTurnActionsCommandGuide(),
    priority: buildChatReleasePriorityPlan("/actions --json"),
    groups: firstRun ? firstRunActionGroups() : [
      {
        id: "capture",
        label: "Capture response",
        commands: ["/copy", "/last"],
        when: assistantAvailable ? "assistant response is available" : "after an assistant response",
        available: assistantAvailable,
        ...(!assistantAvailable ? { unavailableReason: "no assistant response yet" } : {})
      },
      {
        id: "review",
        label: "Review edits",
        commands: ["/diff --json", "/undo --json", "/redo --json"],
        when: editsAvailable ? "edits are available in this session" : "after a workflow writes reviewed edits",
        available: editsAvailable,
        ...(!editsAvailable ? { unavailableReason: "no edits available yet" } : {})
      },
      {
        id: "verify",
        label: "Verify locally",
        commands: ["/test [command]", "/release checklist --json"],
        when: "before shipping or handoff",
        available: true
      },
      {
        id: "components",
        label: "Inspect framework",
        commands: CHAT_FRAMEWORK_ORGAN_COMMANDS,
        when: "before relying on memory, tools/MCP, realtime, society/tasks, permissions, or health",
        available: true
      },
      {
        id: "handoff",
        label: "Handoff",
        commands: ["/copy-context --json", "/handoff --json"],
        when: "when another engineer, session, or messaging app should continue",
        available: true
      }
    ],
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    next,
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      readsFiles: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildTurnActionsCommandGuide(): ChatTurnActionsCommandGuide {
  const shipPath = ["/components --json", "/copy-context --json", "/release checklist --json", "/actions --json"] as const;
  return {
    protocol: "omega-chat-actions-command-guide/v0",
    status: "cohesive",
    sourceCommand: "/actions --json",
    releaseV1Priority: ["first-run setup", "live status", "component audit", "manual handoff", "release readiness", "actions"],
    guideLoop: CHAT_COMMAND_GUIDE_LOOP,
    humanGuideLoop: CHAT_COMMAND_GUIDE_LOOP.map(displayChatCommandForHuman),
    firstRunPath: CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
    humanFirstRunPath: CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS.map(displayChatCommandForHuman),
    shipPath,
    humanShipPath: shipPath.map(displayChatCommandForHuman),
    startWork: formatChatStartWorkHumanOptions().split(" | "),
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
  };
}

function firstRunActionGroups(): readonly ChatTurnActionGroup[] {
  return [
    {
      id: "setup",
      label: "Finish setup",
      commands: FIRST_RUN_SETUP_COMMANDS,
      when: "before the first model turn",
      available: true
    },
    {
      id: "components",
      label: "Inspect components",
      commands: FIRST_RUN_COMPONENT_COMMANDS,
      when: "before relying on memory, tools, realtime, permissions, or background tasks",
      available: true
    },
    {
      id: "live",
      label: "Inspect live terminal",
      commands: FIRST_RUN_LIVE_COMMANDS,
      when: "any time the terminal feels stuck or noisy",
      available: true
    },
    {
      id: "commands",
      label: "Find commands",
      commands: FIRST_RUN_COMMAND_GUIDE_COMMANDS,
      when: "when you need the smallest path through the slash surface",
      available: true
    },
    {
      id: "messaging",
      label: "Prepare messaging handoff",
      commands: FIRST_RUN_MESSAGING_COMMANDS,
      when: "when the result needs to move to a messaging app without claiming backend delivery",
      available: true
    },
    {
      id: "context",
      label: "Add context",
      commands: FIRST_RUN_CONTEXT_COMMANDS,
      when: "before asking Omega to edit or reason over project files",
      available: true
    }
  ];
}

function uniqueTurnActionCommands(commands: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const command of commands) {
    if (seen.has(command)) {
      continue;
    }
    seen.add(command);
    out.push(command);
  }
  return out;
}

function formatChatTurnActionsReceipt(receipt: ChatTurnActionsReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ actions: receipt })}\n`;
  }
  if (!receipt.availability.postTurnActionsAvailable) {
    const live = receipt.operatorLiveSummary;
    const guide = receipt.commandGuide;
    return [
      "",
      "  action center:",
      `    state    : ${receipt.operatorHints.state}`,
      `    live ux  : state=${live.state} active=${live.activeTurn.status} next=${live.nextCommand} | queue=${live.queue.status} ${live.queue.command} | recovery=${live.recovery.preview} then ${live.recovery.run} | no side effects`,
      // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the human view leaves out every maintainer command; --json keeps them.
      ...offeredCommandLine("    guide    : ", guide.humanGuideLoop, " -> "),
      ...offeredCommandLine("    ship     : ", guide.humanShipPath, " -> "),
      ...(receipt.workflow !== undefined ? [`    workflow : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
      `    work     : ${formatChatStartWorkHumanOptions()}`,
      `    setup    : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "setup"))}`,
      `    parts    : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "components"))}`,
      `    live     : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "live"))}`,
      `    loading  : ${receipt.operatorHints.loading}`,
      `    queue    : ${receipt.operatorHints.queue}`,
      `    recovery : ${receipt.operatorHints.recovery}`,
      `    commands : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "commands"))}`,
      `    message  : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "messaging"))}`,
      `    context  : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "context"))}`,
      "    waiting  : response/review/verify/handoff shortcuts unlock after an assistant response or edit",
      `    status   : assistant=${receipt.assistant.available ? "available" : "waiting"} edits=${receipt.edits.count}`,
      `    boundary : ${receipt.operatorHints.boundary}`,
      `    priority : ${formatChatReleasePriorityPath(receipt.priority)}`,
      "",
      `  ${formatFirstRunActionFooter(true)}`,
      "  Search: /help actions",
      ""
    ].join("\n");
  }
  const live = receipt.operatorLiveSummary;
  const guide = receipt.commandGuide;
  return [
    "",
    "  after-turn actions:",
    `    state    : ${receipt.operatorHints.state}`,
    `    live ux  : state=${live.state} active=${live.activeTurn.status} next=${live.nextCommand} | queue=${live.queue.status} ${live.queue.command} | recovery=${live.recovery.preview} then ${live.recovery.run} | no side effects`,
    ...offeredCommandLine("    guide    : ", guide.humanGuideLoop, " -> "),
    ...offeredCommandLine("    ship     : ", guide.humanShipPath, " -> "),
    ...(receipt.workflow !== undefined ? [`    workflow : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    response : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "capture"))}`,
    `    review   : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "review"))}`,
    `    verify   : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "verify"))}`,
    `    parts    : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "components"))}`,
    `    handoff  : ${formatTurnActionGroupCommands(receipt.groups.find((group) => group.id === "handoff"))}`,
    `    loading  : ${receipt.operatorHints.loading}`,
    `    queue    : ${receipt.operatorHints.queue}`,
    `    recovery : ${receipt.operatorHints.recovery}`,
    `    hints    : ${formatTurnActionCommandsForHuman(offeredChatCommands(receipt.operatorHints.commandHints))}`,
    `    status   : assistant=${receipt.assistant.available ? "available" : "waiting"} edits=${receipt.edits.count}`,
    `    boundary : ${receipt.operatorHints.boundary}`,
    `    priority : ${formatChatReleasePriorityPath(receipt.priority)}`,
    "",
    `  ${formatPostTurnActionFooter(true)}`,
    "  Search: /help actions",
    ""
  ].join("\n");
}

function buildTurnActionsLiveSummary(input: {
  readonly firstRun: boolean;
  readonly liveTerminalUx: ChatLiveTerminalUxReceipt;
  readonly nextCommand: string;
}): ChatTurnActionsReceipt["operatorLiveSummary"] {
  return {
    state: input.firstRun ? "first-run-waiting" : "post-turn-ready",
    activeTurn: {
      visible: false,
      status: "not-inspected",
      command: input.liveTerminalUx.activityCommand,
      reason: "/actions is a command receipt; inspect the active turn with /activity --json"
    },
    queue: {
      status: "inspect-only",
      command: "/queue --json",
      policy: input.liveTerminalUx.queuePolicy
    },
    recovery: {
      preview: input.liveTerminalUx.recovery.previewCommand,
      run: input.liveTerminalUx.recovery.modelTurnCommand,
      stop: input.liveTerminalUx.stopCommands,
      inspect: input.liveTerminalUx.recovery.inspect
    },
    nextCommand: input.nextCommand,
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

function buildTurnActionsOperatorHints(input: {
  readonly firstRun: boolean;
  readonly assistantAvailable: boolean;
  readonly editCount: number;
  readonly liveTerminalUx: ChatLiveTerminalUxReceipt;
}): ChatTurnActionsReceipt["operatorHints"] {
  return {
    state: input.firstRun
      ? "first-run waiting; action shortcuts unlock after assistant output or edits"
      : `post-turn ready; assistant=${input.assistantAvailable ? "available" : "waiting"} edits=${input.editCount}`,
    loading: [
      input.liveTerminalUx.loadingStates.join(" -> "),
      `terminal ${input.liveTerminalUx.terminalStates.join(" -> ")}`,
      `inspect ${input.liveTerminalUx.activityCommand}`
    ].join(" | "),
    queue: "inspect /queue --json | command-only slash drains after active turn | prompts queue next turn",
    recovery: [
      `active ${input.liveTerminalUx.recoveryCommands.join(" | ")}`,
      `failed ${input.liveTerminalUx.failureRecoveryCommands.slice(0, 4).join(" | ")}`
    ].join(" | "),
    commandHints: input.firstRun
      ? [...FIRST_RUN_ACTION_COMMANDS, "/help actions"]
      : [...POST_TURN_ACTION_COMMANDS, "/components --json", "/actions --json", "/help actions"],
    boundary: "local action receipt only; no backend delivery, shell, network, writes, or model turn"
  };
}

function formatTurnActionGroupCommands(group: ChatTurnActionGroup | undefined): string {
  if (group === undefined) {
    return "";
  }
  const suffix = group.available ? "" : ` (unavailable: ${group.unavailableReason ?? "not available yet"})`;
  return `${formatTurnActionCommandsForHuman(offeredChatCommands(group.commands))}${suffix}`;
}

function formatTurnActionCommandsForHuman(commands: readonly string[]): string {
  return commands.map(displayChatCommandForHuman).join(" | ");
}

function parseTurnActionArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly token: string; readonly json: boolean } | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean } {
  const token = slashToken(line) || "/actions";
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, token, json };
  }
  return {
    ok: false,
    token,
    args: extras.join(" "),
    json
  };
}

function formatTurnActionsArgumentError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token,
    reason: "unexpected-arguments",
    args,
    detail: "/actions accepts only --json",
    valid: ["/actions", "/actions --json", "/shortcuts", "/after-turn"],
    examples: ["/actions", "/actions --json"],
    next: {
      help: "/help actions",
      commandsJson: "/commands actions --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /actions accepts only --json.",
    `  Extra arguments: ${args}`,
    "  Try: /actions",
    "  Search: /help actions",
    ""
  ].join("\n");
}
