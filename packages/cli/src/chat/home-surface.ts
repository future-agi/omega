import path from "node:path";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { resolveChatColor } from "./theme.js";
import {
  CHAT_COMMAND_GUIDE_LOOP,
  CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
  displayChatCommandForHuman,
  formatChatStartWorkHumanOptions
} from "./command-center.js";
import { buildMessagingHandoffPath, type ChatMessagingHandoffPath } from "./connection-surface.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { chatMaintainerCommandsListed, isMaintainerCommandHidden } from "./command-retirement.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  CHAT_HOME_SHORTCUTS,
  prioritizeChatHomeShortcuts,
  type ChatHomeShortcut
} from "./home-shortcuts.js";
import {
  buildChatLiveTerminalUxReceipt,
  formatLiveTerminalUxOneLine,
  type ChatLiveTerminalUxReceipt
} from "./live-terminal-ux.js";
import {
  buildChatOrganismCockpit,
  formatChatOrganismCockpit,
  type ChatOrganismCockpit,
} from "./organism-cockpit.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary,
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_COMMAND_REFERENCE,
  CHAT_SETUP_NEXT_ALIASES,
  type ChatSetupCommandReference
} from "./setup-wizard.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";
import type { ChatCommandIo } from "./types.js";
import { isInteractiveChatIo } from "./terminal-io.js";
import { writeOut } from "./utils.js";
import { chatWelcome } from "./welcome-surface.js";

const CHAT_HOME_PROTOCOL = "omega-chat-home/v0";
const CHAT_HOME_FIRST_RUN_PATH_PROTOCOL = "omega-chat-home-first-run-path/v0";
const HOME_ALIASES = ["/dashboard", "/menu"] as const;

/** Which screen reads the human `/home`: line-mode chat, or the interactive TUI (Ink). */
export type ChatHomeSurface = "line" | "tui";

export interface HomeSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getHome: () => ChatHomeState;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /**
   * The TUI renders its own welcome and HUD, and prints `/home` into its transcript, so it takes the
   * command center alone (see {@link formatChatHomeReceipt}). Omitted ⇒ line mode.
   */
  readonly surface?: ChatHomeSurface;
}

export interface ChatHomeState {
  readonly agentId: string;
  readonly model: string;
  readonly providerId: string;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly setupConfigured: boolean;
  readonly isTty: boolean;
  readonly historyMessages: number;
  readonly userTurns: number;
  readonly pinnedContexts: number;
  readonly backgroundTasks: number;
}

export interface ChatHomeLane {
  readonly id: "onboarding" | "now-status" | "components" | "actions" | "commands" | "connect" | "release" | "session" | "receipts";
  readonly label: string;
  readonly intent: string;
  readonly commands: readonly string[];
}

export interface ChatHomePrimaryAction {
  readonly id: "setup" | "status" | "components" | "actions" | "commands" | "connect" | "release" | "handoff";
  readonly label: string;
  readonly status: "next" | "ready" | "optional" | "proof";
  readonly command: string;
  readonly detail: string;
}

export interface ChatHomeReadinessItem {
  readonly id: "setup" | "context" | "components" | "work" | "release" | "handoff";
  readonly label: string;
  readonly status: "next" | "ready" | "active" | "proof" | "blocked";
  readonly command: string;
  readonly detail: string;
}

export interface ChatHomeReadiness {
  readonly protocol: "omega-chat-home-readiness/v0";
  readonly status: "setup-required" | "ready";
  readonly next: string;
  readonly items: readonly ChatHomeReadinessItem[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly localCommandsOnly: true;
  };
}

export interface ChatHomeFirstRunStep {
  readonly id:
    | "project-instructions"
    | "model-auth"
    | "project-context"
    | "component-audit"
    | "memory-transparency"
    | "tools-mcp"
    | "permissions-safety"
    | "realtime-status"
    | "messaging-handoff"
    | "release-readiness"
    | "actions";
  readonly label: string;
  readonly status: "next" | "ready" | "receipt-only" | "manual-handoff";
  readonly command: string;
  readonly detail: string;
}

export interface ChatHomeFirstRunPath {
  readonly protocol: typeof CHAT_HOME_FIRST_RUN_PATH_PROTOCOL;
  readonly status: "setup-required" | "ready";
  readonly next: string;
  readonly steps: readonly ChatHomeFirstRunStep[];
  readonly shortcuts: readonly ChatHomeShortcut[];
  readonly deliveryBoundary: {
    readonly defaultMessagingDelivery: "manual-paste";
    readonly liveMessagingDelivery: "external-setup-required";
    readonly backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup";
  };
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly runsShell: false;
    readonly writes: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatHomeFirstRunGuideStep {
  readonly order: number;
  readonly id:
    | "project-instructions"
    | "setup-cockpit"
    | "questions"
    | "bootstrap"
    | "review-plan"
    | "apply-config"
    | "verify"
    | "terminal"
    | "manual-handoff";
  readonly label: string;
  readonly status: "next" | "ready" | "available" | "optional" | "manual";
  readonly command: string;
  readonly detail: string;
  readonly writes: boolean;
  readonly requiresConfirmation: boolean;
}

export interface ChatHomeFirstRunGuide {
  readonly protocol: "omega-chat-home-first-run-guide/v0";
  readonly status: "setup-required" | "ready";
  readonly nextCommand: string;
  readonly headline: string;
  readonly primaryPath: readonly string[];
  readonly steps: readonly ChatHomeFirstRunGuideStep[];
  readonly reviewGate: {
    readonly dryRun: string;
    readonly apply: string;
    readonly wizard: "/setup wizard";
    readonly writesOnlyAfterReview: true;
    readonly summary: string;
  };
  readonly proof: {
    readonly commands: readonly string[];
    readonly summary: string;
  };
  readonly handoff: {
    readonly command: "/copy-context --json";
    readonly delivery: "manual-paste";
    readonly liveDelivery: "external-setup-required";
    readonly backendDeliveryHidden: true;
  };
  readonly recovery: {
    readonly inspectAnytime: readonly ["/now --json", "/activity --json", "/queue --json"];
    readonly restart: "/home";
    readonly help: readonly ["/quickstart", "/help setup", "/commands setup --json"];
  };
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly commandsNotExecuted: true;
    readonly writesByDefault: false;
    readonly confirmedWriteCommands: readonly string[];
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatHomeFrameworkOrgan {
  readonly id:
    | "memory"
    | "tools-mcp"
    | "realtime"
    | "society-tasks"
    | "permissions"
    | "health";
  readonly label: string;
  readonly status: "local-receipt" | "receipt-only-until-explicit-live" | "manual-or-local";
  readonly command: string;
  readonly commands: readonly string[];
  readonly userValue: string;
  readonly safety: {
    readonly commandOnly: true;
    readonly localChatLayerOnly: true;
    readonly liveNetworkByDefault: false;
    readonly modelTurn: false;
  };
}

export interface ChatHomeOnboardingPath {
  readonly protocol: "omega-chat-home-onboarding-path/v0";
  readonly status: "setup-required" | "ready";
  readonly next: string;
  readonly source: "CHAT_SETUP_COMMAND_REFERENCE";
  readonly entrypoint: ChatSetupCommandReference["entrypoint"];
  readonly aliases: ChatSetupCommandReference["aliases"];
  readonly nextEntrypoints: ChatSetupCommandReference["nextEntrypoints"];
  readonly canonicalCommands: ChatSetupCommandReference["inventory"]["canonicalCommands"];
  readonly stages: ChatSetupCommandReference["inventory"]["firstRunStages"];
  readonly answerFile: ChatSetupCommandReference["inventory"]["answerFilePath"];
  readonly answerFileBootstrap: ChatSetupCommandReference["answerFileBootstrap"];
  readonly automation: ChatSetupCommandReference["inventory"]["firstRunAutomation"];
  readonly proofCommands: ChatSetupCommandReference["proofCommands"];
  readonly routeInspectionCommands: ChatSetupCommandReference["routeInspectionCommands"];
  readonly safeNextCommands: ChatSetupCommandReference["safeNextCommands"];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly writesByDefault: false;
    readonly applyRequiresConfirmation: true;
    readonly wizardWritesProjectConfig: true;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetworkByDefault: false;
    readonly modelTurnByDefault: false;
  };
}

export interface ChatHomeShipPath {
  readonly protocol: "omega-chat-home-ship-path/v0";
  readonly status: "setup-required" | "ready";
  readonly next: string;
  readonly commands: readonly string[];
  readonly proofCommands: readonly string[];
  readonly handoffCommands: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly commandSafetyVariesByCommand: true;
  };
}

export interface ChatHomeReleaseV1PriorityStage {
  readonly order: number;
  readonly id: "first-run-setup" | "live-status" | "component-audit" | "manual-handoff" | "release-readiness" | "actions";
  readonly label: string;
  readonly intent: string;
  readonly ownerCommand: string;
  readonly commands: readonly string[];
  readonly doneWhen: string;
}

export interface ChatHomeReleaseV1PriorityPlan {
  readonly protocol: "omega-chat-home-release-v1-priority/v0";
  readonly sourceCommand: string;
  readonly policy: "pm-ordered-release-v1-path";
  readonly summary: string;
  readonly stages: readonly ChatHomeReleaseV1PriorityStage[];
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly localChatLayerOnly: true;
    readonly backendHeavyHiddenByDefault: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export interface ChatHomeReceipt {
  readonly protocol: typeof CHAT_HOME_PROTOCOL;
  readonly command: "/home";
  readonly aliases: typeof HOME_ALIASES;
  readonly source: "chat-home-surface";
  readonly invokedAs: string;
  readonly generatedAt: string;
  readonly session: {
    readonly id: string;
    readonly projectId: string;
    readonly workspace: string;
    readonly agentId: string;
    readonly model: string;
    readonly providerId: string;
    readonly setup: "configured" | "not-configured";
    readonly tty: boolean;
    readonly turns: number;
    readonly messages: number;
    readonly pinnedContexts: number;
    readonly backgroundTasks: number;
  };
  readonly primaryActions: readonly ChatHomePrimaryAction[];
  readonly readiness: ChatHomeReadiness;
  readonly firstRunGuide: ChatHomeFirstRunGuide;
  readonly firstRunPath: ChatHomeFirstRunPath;
  readonly frameworkOrgans: readonly ChatHomeFrameworkOrgan[];
  readonly onboardingPath: ChatHomeOnboardingPath;
  readonly messagingHandoff: ChatMessagingHandoffPath;
  readonly shipPath: ChatHomeShipPath;
  readonly liveTerminalUx: ChatLiveTerminalUxReceipt;
  readonly organism: ChatOrganismCockpit;
  readonly workflow: ChatWorkflowCockpitSummary;
  readonly priority: ChatHomeReleaseV1PriorityPlan;
  readonly lanes: readonly ChatHomeLane[];
  readonly shortcuts: readonly ChatHomeShortcut[];
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly runsShell: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

/** The release v1 order the `/home` card prints for OMEGA_MAINTAINER=1 (its component-audit and release-readiness stages are maintainer commands). */
const HOME_RELEASE_FLOW = "first-run setup -> live status -> component audit -> manual handoff -> release readiness -> actions";

const HOME_LANES: readonly ChatHomeLane[] = [
  {
    id: "onboarding",
    label: "First-run setup",
    intent: "finish onboarding, bootstrap answers, dry-run/apply reviewed config, then check, verify, and smoke before model work",
    commands: CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS
  },
  {
    id: "now-status",
    label: "Live status",
    intent: "inspect the current turn, session posture, activity, and safest next step",
    commands: ["/now --json", "/status --json", "/activity --json"]
  },
  {
    id: "components",
    label: "Component audit",
    intent: "verify the real local chat organs before promising workflows: memory, tools/MCP, realtime, society/tasks, permissions, and capabilities",
    commands: CHAT_FRAMEWORK_ORGAN_COMMANDS
  },
  {
    id: "connect",
    label: "Handoff",
    intent: "prepare manual-paste messaging handoff, resumable session, channel status, and notification posture while live delivery stays external",
    commands: CHAT_MANUAL_HANDOFF_COMMANDS
  },
  {
    id: "release",
    label: "Release readiness",
    intent: "inspect ship checklist, readiness, proof evidence, and package handoff",
    commands: ["/release checklist --json", "/readiness --json", "/release evidence --json", "/release package --json"]
  },
  {
    id: "actions",
    label: "Actions",
    intent: "choose after-turn actions, response capture, live status, context moves, checks, release checklist, and handoff without starting backend work",
    commands: ["/actions --json", "/copy", "/last", "/now --json", "/context next --json", "/diff --json", "/test [command]", "/release checklist --json", "/handoff --json"]
  },
  {
    id: "commands",
    label: "Commands / help",
    intent: "open the compact guide loop, searchable command inventory, and one-command help",
    commands: CHAT_COMMAND_GUIDE_LOOP
  },
  {
    id: "session",
    label: "Session recap",
    intent: "recap, resume, export, or hand off durable chat state",
    commands: ["/status --json", "/sessions --json", "/recap --json", "/summary --json", "/handoff --json"]
  },
  {
    id: "receipts",
    label: "Receipt-only detail",
    intent: "inspect deeper local receipts only when needed; backend-required or provider-heavy delivery remains hidden until explicit setup",
    commands: ["/home --json", "/commands --json", "/setup verify --json", "/permissions --json", "/capabilities --json"]
  }
];

export function createHomeSlashCommand<Ctx>(
  input: HomeSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/home",
    aliases: HOME_ALIASES,
    summary: "show the live terminal chat control center",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseHomeArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatHomeArgumentError(line, parsed.args, parsed.json));
        return;
      }
      const receipt = buildChatHomeReceipt(input.getHome(), slashToken(line) || "/home", input.getLastWorkflowReceipt?.());
      writeOut(input.io, formatChatHomeReceipt(receipt, parsed.json, resolveChatColor(input.io), input.surface ?? "line", !isInteractiveChatIo(input.io)));
    }
  };
}

export function buildChatHomeReceipt(
  state: ChatHomeState,
  invokedAs = "/home",
  workflowReceipt?: ChatWorkflowTurnReceipt,
): ChatHomeReceipt {
  const primaryActions = buildHomePrimaryActions(state);
  const readiness = buildHomeReadiness(state);
  const onboardingPath = buildHomeOnboardingPath(state);
  const messagingHandoff = buildMessagingHandoffPath();
  const firstRunGuide = buildHomeFirstRunGuide(state, onboardingPath, messagingHandoff);
  const firstRunPath = buildHomeFirstRunPath(state, onboardingPath, messagingHandoff);
  const frameworkOrgans = buildHomeFrameworkOrgans();
  const shipPath = buildHomeShipPath(state);
  const priority = buildHomeReleaseV1PriorityPlan(`${invokedAs} --json`);
  const organism = buildChatOrganismCockpit({
    sourceCommand: `${invokedAs} --json`,
    setupConfigured: state.setupConfigured,
    backgroundTasks: state.backgroundTasks,
    pinnedContexts: state.pinnedContexts,
    ...(workflowReceipt !== undefined ? { workflowReceipt } : {}),
  });
  return {
    protocol: CHAT_HOME_PROTOCOL,
    command: "/home",
    aliases: HOME_ALIASES,
    source: "chat-home-surface",
    invokedAs,
    generatedAt: new Date().toISOString(),
    session: {
      id: state.sessionId,
      projectId: state.projectId,
      workspace: path.resolve(state.workspaceRoot),
      agentId: state.agentId,
      model: state.model,
      providerId: state.providerId,
      setup: state.setupConfigured ? "configured" : "not-configured",
      tty: state.isTty,
      turns: state.userTurns,
      messages: state.historyMessages,
      pinnedContexts: state.pinnedContexts,
      backgroundTasks: state.backgroundTasks
    },
    primaryActions,
    readiness,
    firstRunGuide,
    firstRunPath,
    frameworkOrgans,
    onboardingPath,
    messagingHandoff,
    shipPath,
    liveTerminalUx: buildChatLiveTerminalUxReceipt("/home --json"),
    organism,
    workflow: buildWorkflowCockpitSummary(workflowReceipt),
    priority,
    lanes: HOME_LANES,
    shortcuts: prioritizeChatHomeShortcuts(CHAT_HOME_SHORTCUTS),
    next: [
      "/instructions --json",
      CHAT_SETUP_NEXT_ALIASES[0],
      "/setup next --json",
      "/setup verify --json",
      "/now --json",
      "/status --json",
      "/activity --json",
      ...CHAT_FRAMEWORK_ORGAN_COMMANDS,
      "/copy-context --json",
      "/handoff --json",
      shipPath.next,
      "/readiness --json",
      "/release --json",
      "/actions --json",
      "/quickstart",
      "/commands --json",
      "/help <query>",
      "/context next --json",
      "/workflows --json",
      "/summary --json"
    ],
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      writes: false,
      runsShell: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildHomeReleaseV1PriorityPlan(sourceCommand: string): ChatHomeReleaseV1PriorityPlan {
  const stages: readonly ChatHomeReleaseV1PriorityStage[] = [
    {
      order: 1,
      id: "first-run-setup",
      label: "First-run setup",
      intent: "load project instructions, inspect setup, bootstrap answers, dry-run/apply reviewed config, then check, verify, and smoke before model work, app delivery, or release proof",
      ownerCommand: "/instructions --json",
      commands: CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS,
      doneWhen: "the operator knows project instructions, setup status, answer bootstrap path, review/apply gate, verification, smoke, and terminal posture"
    },
    {
      order: 2,
      id: "live-status",
      label: "Live status",
      intent: "show the current turn, queue, activity, and recovery state before choosing work",
      ownerCommand: "/now --json",
      commands: ["/now --json", "/status --json", "/activity --json", "/queue --json"],
      doneWhen: "the operator can see whether the terminal is waiting, running, retrying, or blocked"
    },
    {
      order: 3,
      id: "component-audit",
      label: "Component audit",
      intent: "inspect local memory, tools/MCP, realtime, society/tasks, permissions, and capability receipts before handoff or release",
      ownerCommand: "/components --json",
      commands: CHAT_FRAMEWORK_ORGAN_COMMANDS,
      doneWhen: "the operator can see which local chat-layer organs are wired and which are receipt-only"
    },
    {
      order: 4,
      id: "manual-handoff",
      label: "Handoff",
      intent: "package manual-paste handoff, session resume, channel status, and notification posture while live delivery stays external setup",
      ownerCommand: "/copy-context --json",
      commands: CHAT_MANUAL_HANDOFF_COMMANDS,
      doneWhen: "context, continuation instructions, resumable session, channel status, and notification posture are ready without claiming backend delivery"
    },
    {
      order: 5,
      id: "release-readiness",
      label: "Release readiness",
      intent: "inspect checklist, readiness, persisted evidence, and package receipts",
      ownerCommand: "/release checklist --json",
      commands: ["/release checklist --json", "/readiness --json", "/release evidence --json", "/release package --json"],
      doneWhen: "release blockers, proof evidence, and package status are visible as receipts"
    },
    {
      order: 6,
      id: "actions",
      label: "Actions",
      intent: "choose after-turn shortcuts, response capture, live status, context moves, local checks, review commands, release checklist, and handoff",
      ownerCommand: "/actions --json",
      commands: ["/actions --json", "/copy", "/last", "/now --json", "/context next --json", "/diff --json", "/test [command]", "/release checklist --json", "/handoff --json"],
      doneWhen: "the operator has clear next actions after status, handoff, and release inspection"
    }
  ];
  return {
    protocol: "omega-chat-home-release-v1-priority/v0",
    sourceCommand,
    policy: "pm-ordered-release-v1-path",
    summary: "Use this order for release v1: first-run setup, live status, component audit, manual handoff, release readiness, actions.",
    stages,
    next: CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
    safety: {
      receiptOnly: true,
      commandOnly: true,
      localChatLayerOnly: true,
      backendHeavyHiddenByDefault: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

export function formatChatHomeReceipt(receipt: ChatHomeReceipt, json: boolean, color = false, surface: ChatHomeSurface = "line", script = false): string {
  if (json) {
    return `${JSON.stringify({ home: receipt })}\n`;
  }
  if (receipt.session.providerId === "startup-remediation") {
    return formatStartupRemediationHomeReceipt(receipt, color, script);
  }
  if (surface === "tui") {
    return formatTuiChatHomeReceipt(receipt);
  }
  const welcome = chatWelcome(
    receipt.session.agentId,
    receipt.session.model,
    receipt.session.workspace,
    receipt.session.projectId,
    receipt.session.id,
    { setupConfigured: receipt.session.setup === "configured", color, workflow: receipt.workflow, script }
  );
  const setupItem = receipt.readiness.items.find((item) => item.id === "setup");
  const contextItem = receipt.readiness.items.find((item) => item.id === "context");
  const releaseItem = receipt.readiness.items.find((item) => item.id === "release");
  const actionsLane = receipt.lanes.find((lane) => lane.id === "actions");
  // OT-FIX-TUI-1-d: the release flow, the component-audit and release-readiness lines and every maintainer command
  // in a list print only for OMEGA_MAINTAINER=1 (formatHomeCommandList and the step and shortcut filters).
  const maintainer = chatMaintainerCommandsListed();
  return [
    welcome.replace(/\s*$/, ""),
    "",
    "  command center:",
    ...(maintainer ? ["    flow:", `      ${HOME_RELEASE_FLOW}`] : []),
    "    shortcuts:",
    ...formatHomeShortcutRows(receipt.shortcuts),
    "    next:",
    `      setup    ${formatHomeNextItem(setupItem, receipt.onboardingPath.next)}`,
    `      live     ${formatHomeCommandList(["/now --json", "/status --json", "/activity --json"])}`,
    ...(maintainer ? [`      parts    ready   ${formatHomeCommandList(["/components --json", "/framework --json"])}`] : []),
    `      handoff  optional ${formatHomeCommandList(CHAT_MANUAL_HANDOFF_COMMANDS)}`,
    ...(maintainer ? [`      release  ${formatHomeNextItem(releaseItem, receipt.shipPath.next)}`] : []),
    `      actions  ready   ${displayChatCommandForHuman("/actions --json")}`,
    `      context  ${formatHomeNextItem(contextItem, receipt.readiness.next)}`,
    `      work     ${formatChatStartWorkHumanOptions()}`,
    "      help     /quickstart | /help <query>",
    "    first-run guide:",
    ...formatHomeFirstRunGuide(receipt.firstRunGuide),
    "    first-run:",
    ...formatHomeFirstRunSteps(receipt.firstRunPath),
    "    framework organs:",
    ...formatHomeFrameworkOrgans(receipt.frameworkOrgans),
    "    organism cockpit:",
    ...formatHomeOrganismCockpit(receipt.organism),
    "    delivery:",
    `      messaging ${receipt.messagingHandoff.delivery}; live=${receipt.messagingHandoff.liveDelivery}; backend delivery hidden until explicit receipt/provider setup`,
    "    status:",
    `      provider ${receipt.session.providerId} | setup=${receipt.session.setup} | turns=${receipt.session.turns} | context=${receipt.session.pinnedContexts} | tasks=${receipt.session.backgroundTasks}`,
    `      live     ${formatLiveTerminalUxOneLine(receipt.liveTerminalUx)}`,
    `      workflow ${formatWorkflowCockpitSummary(receipt.workflow)}`,
    ...(maintainer ? [`      priority ${HOME_RELEASE_FLOW}`] : []),
    `      handoff  ${receipt.messagingHandoff.delivery}; live=${receipt.messagingHandoff.liveDelivery}; next=${displayChatCommandForHuman(receipt.messagingHandoff.primaryCommand)}`,
    "    commands:",
    `      onboarding ${formatHomeCommandList(CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS)}`,
    `      live       ${formatHomeCommandList(["/now --json", "/status --json", "/activity --json"])}`,
    `      parts      ${formatHomeCommandList(CHAT_FRAMEWORK_ORGAN_COMMANDS)}`,
    `      handoff    ${formatHomeCommandList(CHAT_MANUAL_HANDOFF_COMMANDS)}`,
    ...(maintainer ? [`      release    ${formatHomeCommandList(["/release checklist --json", "/readiness --json", "/release evidence --json", "/release package --json"])}`] : []),
    `      actions    ${formatHomeCommandList(actionsLane?.commands ?? ["/actions --json"])}`,
    `      work       ${formatChatStartWorkHumanOptions()}`,
    `      help       ${CHAT_COMMAND_GUIDE_LOOP.map(displayChatCommandForHuman).join(" -> ")}`,
    "    receipt-only:",
    "      detail     /home --json | /commands --json | /commands --all",
    "      backend    tool/provider delivery stays hidden until an explicit receipt or provider setup asks for it",
    "    receipt  no model turn | no shell | no network | no writes | no secret reads",
    ""
  ].join("\n");
}

/**
 * `/home` in the interactive TUI (f0010): the command center without the line-mode welcome block
 * ('What do you want to build?', the ▸ menu, 'first time here?' — the TUI draws its own welcome and
 * HUD, and these lines landed in its transcript as dead text) and without the machinery sections
 * (first-run guide, framework organs, organism cockpit, live-state vocabulary). `/home --json` still
 * carries every one of them.
 */
function formatTuiChatHomeReceipt(receipt: ChatHomeReceipt): string {
  const setupItem = receipt.readiness.items.find((item) => item.id === "setup");
  const contextItem = receipt.readiness.items.find((item) => item.id === "context");
  const releaseItem = receipt.readiness.items.find((item) => item.id === "release");
  const maintainer = chatMaintainerCommandsListed();
  return [
    "",
    "  command center:",
    "    shortcuts:",
    ...formatHomeShortcutRows(receipt.shortcuts),
    "    next:",
    `      setup    ${formatHomeNextItem(setupItem, receipt.onboardingPath.next)}`,
    `      live     ${formatHomeCommandList(["/now --json", "/status --json", "/activity --json"])}`,
    ...(maintainer ? [`      parts    ready   ${formatHomeCommandList(["/components --json", "/framework --json"])}`] : []),
    `      handoff  optional ${formatHomeCommandList(CHAT_MANUAL_HANDOFF_COMMANDS)}`,
    ...(maintainer ? [`      release  ${formatHomeNextItem(releaseItem, receipt.shipPath.next)}`] : []),
    `      actions  ready   ${displayChatCommandForHuman("/actions --json")}`,
    `      context  ${formatHomeNextItem(contextItem, receipt.readiness.next)}`,
    `      work     ${formatChatStartWorkHumanOptions()}`,
    "      help     /quickstart | /help <query>",
    "    status:",
    `      provider ${receipt.session.providerId} | setup=${receipt.session.setup} | turns=${receipt.session.turns} | context=${receipt.session.pinnedContexts} | tasks=${receipt.session.backgroundTasks}`,
    "    detail     /home --json (full receipt) | /onboarding (first-run setup) | /commands",
    ""
  ].join("\n");
}

function formatStartupRemediationHomeReceipt(receipt: ChatHomeReceipt, color = false, script = false): string {
  const welcome = chatWelcome(
    receipt.session.agentId,
    receipt.session.model,
    receipt.session.workspace,
    receipt.session.projectId,
    receipt.session.id,
    { setupConfigured: receipt.session.setup === "configured", color, workflow: receipt.workflow, script }
  );
  const setupItem = receipt.readiness.items.find((item) => item.id === "setup");
  const releaseItem = receipt.readiness.items.find((item) => item.id === "release");
  const maintainer = chatMaintainerCommandsListed();
  return [
    welcome.replace(/\s*$/, ""),
    "",
    "  command center:",
    ...(maintainer ? ["    flow:", `      ${HOME_RELEASE_FLOW}`] : []),
    "    shortcuts:",
    ...formatHomeShortcutRows(receipt.shortcuts),
    "    next:",
    `      setup    ${formatHomeNextItem(setupItem, receipt.onboardingPath.next)}`,
    `      live     ${formatHomeCommandList(["/now --json", "/status --json", "/activity --json"])}`,
    ...(maintainer ? [`      parts    ready   ${formatHomeCommandList(["/components --json", "/framework --json"])}`] : []),
    `      handoff  optional ${formatHomeCommandList(CHAT_MANUAL_HANDOFF_COMMANDS)}`,
    ...(maintainer ? [`      release  ${formatHomeNextItem(releaseItem, receipt.shipPath.next)}`] : []),
    `      actions  ready   ${displayChatCommandForHuman("/actions --json")}`,
    "      retry    /retry-start",
    "    first-run guide:",
    ...formatHomeFirstRunGuide(receipt.firstRunGuide),
    "    first-run:",
    ...formatHomeFirstRunSteps(receipt.firstRunPath),
    "    framework organs:",
    ...formatHomeFrameworkOrgans(receipt.frameworkOrgans),
    "    organism cockpit:",
    ...formatHomeOrganismCockpit(receipt.organism),
    "    delivery:",
    `      messaging ${receipt.messagingHandoff.delivery}; live=${receipt.messagingHandoff.liveDelivery}; backend delivery hidden until explicit receipt/provider setup`,
    "    status:",
    `      provider ${receipt.session.providerId} | setup=${receipt.session.setup} | turns=0 | model turns blocked`,
    `      live     ${formatLiveTerminalUxOneLine(receipt.liveTerminalUx)}`,
    `      workflow ${formatWorkflowCockpitSummary(receipt.workflow)}`,
    ...(maintainer ? [`      priority ${HOME_RELEASE_FLOW}`] : []),
    `      handoff  ${receipt.messagingHandoff.delivery}; live=${receipt.messagingHandoff.liveDelivery}; next=${displayChatCommandForHuman(receipt.messagingHandoff.primaryCommand)}`,
    "    commands:",
    `      onboarding ${formatHomeCommandList(CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS)}`,
    `      live       ${formatHomeCommandList(["/now --json", "/status --json", "/activity --json"])}`,
    `      parts      ${formatHomeCommandList(CHAT_FRAMEWORK_ORGAN_COMMANDS)}`,
    `      handoff    ${formatHomeCommandList(CHAT_MANUAL_HANDOFF_COMMANDS)}`,
    ...(maintainer ? [`      release    ${formatHomeCommandList(["/release checklist --json", "/readiness --json"])}`] : []),
    `      actions    ${formatHomeCommandList(["/actions --json", "/summary --json", "/retry-start"])}`,
    `      help       ${CHAT_COMMAND_GUIDE_LOOP.map(displayChatCommandForHuman).join(" -> ")}`,
    "    receipt-only:",
    "      detail     /home --json | /commands --json | /commands --all | /quickstart | /retry-start | /exit",
    "      backend    tool/provider delivery stays hidden until setup/auth is fixed and explicitly inspected",
    "    blocked   model turns, file/workflow commands, shell checks, and workspace edits until setup/auth is fixed",
    "    receipt   no model turn | no shell | no network | no writes | no secret reads",
    ""
  ].join("\n");
}

function formatHomeShortcutRows(allShortcuts: readonly ChatHomeShortcut[]): readonly string[] {
  // OT-FIX-TUI-1-d: a shortcut to a maintainer command (`[4] Release readiness /release checklist`) only for OMEGA_MAINTAINER=1.
  // The column width stays that of every shortcut, so the rows line up the same either way.
  const shortcuts = allShortcuts.filter((shortcut) => !isMaintainerCommandHidden(shortcut.command));
  const labelWidth = Math.max(16, ...allShortcuts.map((shortcut) => shortcut.label.length));
  return shortcuts.map((shortcut) =>
    `      [${shortcut.key}] ${shortcut.label.padEnd(labelWidth)} ${displayChatCommandForHuman(shortcut.command)}`
  );
}

function formatHomeNextItem(
  item: ChatHomeReadinessItem | undefined,
  fallbackCommand: string
): string {
  if (item === undefined) {
    return displayChatCommandForHuman(fallbackCommand);
  }
  return `${item.status.padEnd(7)} ${displayChatCommandForHuman(item.command)}`;
}

function formatHomeCommandList(commands: readonly string[]): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const command of commands) {
    // OT-FIX-TUI-1-d: a list names a maintainer command only for OMEGA_MAINTAINER=1.
    if (isMaintainerCommandHidden(command)) {
      continue;
    }
    const displayCommand = displayChatCommandForHuman(command);
    if (displayCommand.trim().length === 0 || seen.has(displayCommand)) {
      continue;
    }
    seen.add(displayCommand);
    out.push(displayCommand);
  }
  return out.join(" | ");
}

function formatHomeFirstRunGuide(guide: ChatHomeFirstRunGuide): readonly string[] {
  const next = displayChatCommandForHuman(guide.nextCommand);
  return [
    `      next command ${next} - ${guide.headline}`,
    `      one path     ${guide.primaryPath.map(displayChatCommandForHuman).join(" -> ")}`,
    `      review gate  ${displayChatCommandForHuman(guide.reviewGate.dryRun)} before ${displayChatCommandForHuman(guide.reviewGate.apply)}; /setup wizard asks interactively before writing`,
    `      proof        ${guide.proof.commands.map(displayChatCommandForHuman).join(" | ")} - ${guide.proof.summary}`,
    `      handoff      ${displayChatCommandForHuman(guide.handoff.command)} (${guide.handoff.delivery}; live=${guide.handoff.liveDelivery}; backend hidden)`,
    `      recover      ${guide.recovery.inspectAnytime.map(displayChatCommandForHuman).join(" | ")} | ${guide.recovery.help.join(" | ")}`,
    "      safety       no writes by default | no shell | no network | no secret reads | no model turn"
  ];
}

function formatHomeFirstRunSteps(path: ChatHomeFirstRunPath): readonly string[] {
  // OT-FIX-TUI-1-d: the component-audit and release-readiness steps run maintainer commands; OMEGA_MAINTAINER=1 only.
  const visibleSteps = path.steps.filter((step) => !isMaintainerCommandHidden(step.command));
  const labelWidth = Math.max(20, ...visibleSteps.map((step) => step.label.length));
  return visibleSteps.map((step) =>
    `      ${step.label.padEnd(labelWidth)} ${step.status.padEnd(13)} ${displayChatCommandForHuman(step.command)} - ${step.detail}`
  );
}

function formatHomeFrameworkOrgans(organs: readonly ChatHomeFrameworkOrgan[]): readonly string[] {
  const labelWidth = Math.max(14, ...organs.map((organ) => organ.label.length));
  const statusWidth = Math.max(23, ...organs.map((organ) => organ.status.length));
  return organs.map((organ) =>
    `      ${organ.label.padEnd(labelWidth)} ${organ.status.padEnd(statusWidth)} ${formatHomeCommandList(organ.commands)} - ${organ.userValue}`
  );
}

function formatHomeOrganismCockpit(cockpit: ChatOrganismCockpit): readonly string[] {
  // OT-FIX-TUI-1-d: the organ inspected by a maintainer command (`/framework`, `/components`) only for OMEGA_MAINTAINER=1.
  const organs = cockpit.organs.filter((organ) => !isMaintainerCommandHidden(organ.command));
  return formatChatOrganismCockpit({ ...cockpit, organs }).map((line) => `      ${line}`);
}

function buildHomeFirstRunGuide(
  state: ChatHomeState,
  onboardingPath: ChatHomeOnboardingPath,
  messagingHandoff: ChatMessagingHandoffPath
): ChatHomeFirstRunGuide {
  const setupReady = state.setupConfigured;
  const commands = onboardingPath.canonicalCommands;
  const dryRun = onboardingPath.answerFileBootstrap.commands.dryRun;
  const apply = onboardingPath.answerFileBootstrap.commands.apply;
  const writeBootstrap = CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND;
  const primaryPath = uniqueHomeGuideCommands([
    "/instructions --json",
    "/onboarding --json",
    commands.questions,
    writeBootstrap,
    dryRun,
    apply,
    commands.check,
    commands.verify,
    commands.smoke,
    "/terminal-setup --json",
    messagingHandoff.primaryCommand
  ]);
  const nextCommand = setupReady ? commands.verify : "/instructions --json";
  return {
    protocol: "omega-chat-home-first-run-guide/v0",
    status: setupReady ? "ready" : "setup-required",
    nextCommand,
    headline: setupReady
      ? "setup is configured; verify local proof, terminal posture, and handoff before release"
      : "use one first-run path before model work, app delivery, or release proof",
    primaryPath,
    steps: [
      homeFirstRunGuideStep({
        order: 1,
        id: "project-instructions",
        label: "Project instructions",
        status: setupReady ? "ready" : "next",
        command: "/instructions --json",
        detail: "load repo and project instructions first",
        writes: false,
        requiresConfirmation: false
      }),
      homeFirstRunGuideStep({
        order: 2,
        id: "setup-cockpit",
        label: "Setup cockpit",
        status: setupReady ? "ready" : "available",
        command: "/onboarding --json",
        detail: "open the setup decision point and exact next action",
        writes: false,
        requiresConfirmation: false
      }),
      homeFirstRunGuideStep({
        order: 3,
        id: "questions",
        label: "Questions",
        status: setupReady ? "ready" : "available",
        command: commands.questions,
        detail: "see all setup questions before generating or applying answers",
        writes: false,
        requiresConfirmation: false
      }),
      homeFirstRunGuideStep({
        order: 4,
        id: "bootstrap",
        label: "Bootstrap answers",
        status: setupReady ? "ready" : "available",
        command: writeBootstrap,
        detail: `write ${onboardingPath.answerFile} without starting model work`,
        writes: true,
        requiresConfirmation: true
      }),
      homeFirstRunGuideStep({
        order: 5,
        id: "review-plan",
        label: "Review plan",
        status: setupReady ? "ready" : "available",
        command: dryRun,
        detail: "dry-run the answer file and inspect proposed config changes",
        writes: false,
        requiresConfirmation: false
      }),
      homeFirstRunGuideStep({
        order: 6,
        id: "apply-config",
        label: "Apply config",
        status: setupReady ? "ready" : "optional",
        command: apply,
        detail: "write setup config only after reviewing the dry-run or use /setup wizard interactively",
        writes: true,
        requiresConfirmation: true
      }),
      homeFirstRunGuideStep({
        order: 7,
        id: "verify",
        label: "Verify and smoke",
        status: setupReady ? "ready" : "available",
        command: commands.verify,
        detail: "check sandbox, setup, credential posture, and smoke readiness",
        writes: false,
        requiresConfirmation: false
      }),
      homeFirstRunGuideStep({
        order: 8,
        id: "terminal",
        label: "Terminal posture",
        status: "available",
        command: "/terminal-setup --json",
        detail: "confirm loading states, statusline, keymap, and first-run terminal posture",
        writes: false,
        requiresConfirmation: false
      }),
      homeFirstRunGuideStep({
        order: 9,
        id: "manual-handoff",
        label: "Manual handoff",
        status: "manual",
        command: messagingHandoff.primaryCommand,
        detail: "package manual-paste context; live app delivery stays external",
        writes: false,
        requiresConfirmation: false
      })
    ],
    reviewGate: {
      dryRun,
      apply,
      wizard: "/setup wizard",
      writesOnlyAfterReview: true,
      summary: "dry-run first; writes require --yes or the interactive wizard confirmation"
    },
    proof: {
      commands: [commands.check, commands.verify, commands.smoke, "/terminal-setup --json"],
      summary: "prove setup, sandbox, smoke posture, and terminal UX before release work"
    },
    handoff: {
      command: "/copy-context --json",
      delivery: messagingHandoff.delivery,
      liveDelivery: messagingHandoff.liveDelivery,
      backendDeliveryHidden: true
    },
    recovery: {
      inspectAnytime: ["/now --json", "/activity --json", "/queue --json"],
      restart: "/home",
      help: ["/quickstart", "/help setup", "/commands setup --json"]
    },
    safety: {
      receiptOnly: true,
      commandOnly: true,
      commandsNotExecuted: true,
      writesByDefault: false,
      confirmedWriteCommands: [writeBootstrap, apply, "/setup wizard"],
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function homeFirstRunGuideStep(input: ChatHomeFirstRunGuideStep): ChatHomeFirstRunGuideStep {
  return input;
}

function uniqueHomeGuideCommands(commands: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const command of commands) {
    if (command.trim().length === 0 || seen.has(command)) {
      continue;
    }
    seen.add(command);
    out.push(command);
  }
  return out;
}

function buildHomeFrameworkOrgans(): readonly ChatHomeFrameworkOrgan[] {
  return [
    homeFrameworkOrgan({
      id: "memory",
      label: "Memory",
      status: "local-receipt",
      command: "/memory --json",
      commands: ["/memory --json", "/learned --json", "/why --json", "/audit <id> --json"],
      userValue: "inspect scoped memory, stored conventions, provenance, conflicts, and rollback path"
    }),
    homeFrameworkOrgan({
      id: "tools-mcp",
      label: "Tools/MCP",
      status: "local-receipt",
      command: "/capabilities --json",
      commands: ["/capabilities --json", "/tools --json", "/mcp list --json", "/resources --json", "/prompts --json"],
      userValue: "see governed tools, MCP, apps, plugins, and skills before use"
    }),
    homeFrameworkOrgan({
      id: "realtime",
      label: "Realtime",
      status: "receipt-only-until-explicit-live",
      command: "/realtime --json",
      commands: ["/realtime --json", "/realtime list --json", "/activity --json", "/notifications --json"],
      userValue: "inspect passive realtime/status receipts; live attach and probes stay explicit"
    }),
    homeFrameworkOrgan({
      id: "society-tasks",
      label: "Society/tasks",
      status: "manual-or-local",
      command: "/society --json",
      commands: ["/agents --json", "/society --json", "/tasks --json", "/background researcher <task>"],
      userValue: "inspect agent lanes, background tasks, cancellation, and merge routes"
    }),
    homeFrameworkOrgan({
      id: "permissions",
      label: "Permissions",
      status: "local-receipt",
      command: "/permissions --json",
      commands: ["/permissions --json", "/sandbox --json", "/approve <command>", "/setup verify --json"],
      userValue: "review sandbox, approvals, permission queue, and setup safety before risky work"
    }),
    homeFrameworkOrgan({
      id: "health",
      label: "Health",
      status: "local-receipt",
      command: "/health --json",
      commands: ["/health --json", "/doctor --json", "/debug --json", "/status --json"],
      userValue: "check session, config, tools, memory, tasks, and recovery posture"
    })
  ];
}

function homeFrameworkOrgan(input: Omit<ChatHomeFrameworkOrgan, "safety">): ChatHomeFrameworkOrgan {
  return {
    ...input,
    safety: {
      commandOnly: true,
      localChatLayerOnly: true,
      liveNetworkByDefault: false,
      modelTurn: false
    }
  };
}

function buildHomePrimaryActions(state: ChatHomeState): readonly ChatHomePrimaryAction[] {
  return [
    state.setupConfigured
      ? {
        id: "setup",
        label: "Onboarding",
        status: "ready",
        command: "/setup verify --json",
        detail: "verify provider, sandbox, and first-run setup posture"
      }
      : {
        id: "setup",
      label: "Onboarding",
      status: "next",
      command: "/instructions --json",
      detail: "read project instructions, then open onboarding before choosing bootstrap, apply, or wizard"
      },
    {
      id: "status",
      label: "Live status",
      status: "ready",
      command: "/now --json",
      detail: "inspect the current turn, setup, context, activity, and safest next step"
    },
    {
      id: "components",
      label: "Component audit",
      status: "ready",
      command: "/components --json",
      detail: "inspect memory, tools/MCP, realtime, society/tasks, permissions, and capability receipts"
    },
    {
      id: "connect",
      label: "Handoff",
      status: "optional",
      command: "/copy-context --json",
      detail: "prepare terminal-first manual handoff with no live app delivery"
    },
    {
      id: "release",
      label: "Release readiness",
      status: "proof",
      command: "/release checklist --json",
      detail: "inspect the same-day ship checklist and exact next proof command"
    },
    {
      id: "actions",
      label: "Actions",
      status: "ready",
      command: "/actions --json",
      detail: "choose after-turn actions, queued commands, and focused local checks"
    },
    {
      id: "commands",
      label: "Commands / help",
      status: "ready",
      command: "/quickstart",
      detail: "open the compact command guide, searchable inventory, and help loop"
    },
    {
      id: "handoff",
      label: "Handoff",
      status: "proof",
      command: "/copy-context --json",
      detail: "package the current session for another engineer"
    }
  ];
}

function buildHomeReadiness(state: ChatHomeState): ChatHomeReadiness {
  const setupReady = state.setupConfigured;
  const hasContext = state.pinnedContexts > 0;
  const hasActiveWork = state.backgroundTasks > 0;
  const items: ChatHomeReadinessItem[] = [
    {
      id: "setup",
      label: "Setup",
      status: setupReady ? "ready" : "next",
      command: setupReady ? "/setup verify --json" : "/instructions --json",
      detail: setupReady ? "configured; verify before release work" : "read project instructions, then open the guided first-run setup path before writing config"
    },
    {
      id: "context",
      label: "Context",
      status: hasContext ? "ready" : "next",
      command: hasContext ? "/context --json" : "/add <path>",
      detail: hasContext ? `${state.pinnedContexts} pinned context item${state.pinnedContexts === 1 ? "" : "s"}` : "pin files before the first coding turn"
    },
    {
      id: "components",
      label: "Components",
      status: "ready",
      command: "/components --json",
      detail: "local receipts for memory, tools/MCP, realtime, society/tasks, permissions, and capabilities"
    },
    {
      id: "work",
      label: "Work",
      status: hasActiveWork ? "active" : "ready",
      command: hasActiveWork ? "/tasks --json" : "/workflows --json",
      detail: hasActiveWork ? `${state.backgroundTasks} background task${state.backgroundTasks === 1 ? "" : "s"} active` : "local workflows and governed checks available"
    },
    {
      id: "release",
      label: "Release",
      status: setupReady ? "proof" : "blocked",
      command: setupReady ? "/release checklist --json" : "/instructions --json",
      detail: setupReady ? "inspect ship checklist and proof path" : "instructions and setup must be completed before release proof"
    },
    {
      id: "handoff",
      label: "Handoff",
      status: "proof",
      command: "/copy-context --json",
      detail: "package current context for another engineer"
    }
  ];
  return {
    protocol: "omega-chat-home-readiness/v0",
    status: setupReady ? "ready" : "setup-required",
    next: items.find((item) => item.status === "next" || item.status === "blocked")?.command ?? "/now --json",
    items,
    safety: {
      receiptOnly: true,
      commandsNotExecuted: true,
      localCommandsOnly: true
    }
  };
}

function buildHomeFirstRunPath(
  state: ChatHomeState,
  onboardingPath: ChatHomeOnboardingPath,
  messagingHandoff: ChatMessagingHandoffPath
): ChatHomeFirstRunPath {
  const setupReady = state.setupConfigured;
  const hasContext = state.pinnedContexts > 0;
  const next = setupReady ? "/now --json" : "/instructions --json";
  return {
    protocol: CHAT_HOME_FIRST_RUN_PATH_PROTOCOL,
    status: setupReady ? "ready" : "setup-required",
    next,
    steps: [
      {
        id: "project-instructions",
        label: "Project instructions",
        status: setupReady ? "ready" : "next",
        command: "/instructions --json",
        detail: "read project and agent instructions before setup, model work, app delivery, or release proof"
      },
      {
        id: "model-auth",
        label: "Model/auth",
        status: setupReady ? "ready" : "receipt-only",
        command: setupReady ? "/setup verify --json" : onboardingPath.next,
        detail: setupReady
          ? `provider ${state.providerId}; model ${state.model}; verify credential and setup posture`
          : `select provider/model and fix auth before model turns; current model ${state.model}`
      },
      {
        id: "project-context",
        label: "Project context",
        status: hasContext ? "ready" : "next",
        command: hasContext ? "/context --json" : "/add <path>",
        detail: hasContext
          ? `${state.pinnedContexts} pinned context item${state.pinnedContexts === 1 ? "" : "s"} ready for the next turn`
          : "pin the files or directories needed for the first coding turn"
      },
      {
        id: "component-audit",
        label: "Component audit",
        status: "receipt-only",
        command: "/components --json",
        detail: "inspect memory, tools/MCP, realtime, society/tasks, permissions, and capabilities before relying on them"
      },
      {
        id: "memory-transparency",
        label: "Memory/transparency",
        status: "receipt-only",
        command: "/memory --json",
        detail: "inspect scoped learning, provenance, and rollback receipts without running a model turn"
      },
      {
        id: "tools-mcp",
        label: "Tools/MCP",
        status: "receipt-only",
        command: "/capabilities --json",
        detail: "inspect governed tools, MCP, apps, plugins, and skills without probing external backends"
      },
      {
        id: "permissions-safety",
        label: "Permissions/safety",
        status: setupReady ? "ready" : "next",
        command: setupReady ? "/permissions --json" : "/setup verify --json",
        detail: "confirm sandbox, approval, permission queue, and setup safety before writes"
      },
      {
        id: "realtime-status",
        label: "Realtime/status",
        status: "receipt-only",
        command: "/activity --json",
        detail: "show loading, queue, retry, and status receipts; no live network starts by default"
      },
      {
        id: "messaging-handoff",
        label: "Messaging handoff",
        status: "manual-handoff",
        command: "/copy-context --json",
        detail: "manual-paste handoff only; live app delivery requires explicit external setup"
      },
      {
        id: "release-readiness",
        label: "Release readiness",
        status: setupReady ? "ready" : "receipt-only",
        command: "/release checklist --json",
        detail: setupReady
          ? "inspect the release checklist and proof path before shipping"
          : "visible as a receipt, but setup must finish before release proof is meaningful"
      },
      {
        id: "actions",
        label: "Actions",
        status: "ready",
        command: "/actions --json",
        detail: "choose response capture, live status, context moves, local checks, release checklist, and handoff commands"
      }
    ],
    shortcuts: prioritizeChatHomeShortcuts(CHAT_HOME_SHORTCUTS),
    deliveryBoundary: {
      defaultMessagingDelivery: messagingHandoff.delivery,
      liveMessagingDelivery: messagingHandoff.liveDelivery,
      backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup"
    },
    safety: {
      receiptOnly: true,
      commandsNotExecuted: true,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildHomeOnboardingPath(state: ChatHomeState): ChatHomeOnboardingPath {
  const reference = CHAT_SETUP_COMMAND_REFERENCE;
  return {
    protocol: "omega-chat-home-onboarding-path/v0",
    status: state.setupConfigured ? "ready" : "setup-required",
    next: state.setupConfigured
      ? reference.inventory.canonicalCommands.verify
      : "/instructions --json",
    source: "CHAT_SETUP_COMMAND_REFERENCE",
    entrypoint: reference.entrypoint,
    aliases: reference.aliases,
    nextEntrypoints: reference.nextEntrypoints,
    canonicalCommands: reference.inventory.canonicalCommands,
    stages: reference.inventory.firstRunStages,
    answerFile: reference.inventory.answerFilePath,
    answerFileBootstrap: reference.answerFileBootstrap,
    automation: reference.inventory.firstRunAutomation,
    proofCommands: reference.proofCommands,
    routeInspectionCommands: reference.routeInspectionCommands,
    safeNextCommands: reference.safeNextCommands,
    safety: {
      receiptOnly: true,
      commandsNotExecuted: true,
      writesByDefault: reference.inventory.safety.writesByDefault,
      applyRequiresConfirmation: reference.inventory.safety.applyRequiresConfirmation,
      wizardWritesProjectConfig: reference.inventory.safety.wizardWritesProjectConfig,
      startsServer: reference.inventory.safety.startsServer,
      readsSecrets: reference.inventory.safety.readsSecrets,
      liveNetworkByDefault: reference.inventory.safety.liveNetworkByDefault,
      modelTurnByDefault: reference.inventory.safety.modelTurnByDefault
    }
  };
}

function buildHomeShipPath(state: ChatHomeState): ChatHomeShipPath {
  const setupCommands = state.setupConfigured
    ? ["/setup verify --json"]
    : CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS;
  const commands = [
    ...setupCommands,
    "/now --json",
    "/components --json",
    "/framework --json",
    ...CHAT_MANUAL_HANDOFF_COMMANDS,
    "/release checklist --json",
    "/release --json",
    "/actions --json",
    "/context next --json",
    "/test [command]",
    "/diff --json"
  ];
  return {
    protocol: "omega-chat-home-ship-path/v0",
    status: state.setupConfigured ? "ready" : "setup-required",
    next: state.setupConfigured ? "/release checklist --json" : CHAT_SETUP_NEXT_ALIASES[0],
    commands,
    proofCommands: [
      "/release run --json",
      "/release evidence --json",
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json"
    ],
    handoffCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
    safety: {
      receiptOnly: true,
      commandsNotExecuted: true,
      commandSafetyVariesByCommand: true
    }
  };
}

function parseHomeArgs(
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

function formatHomeArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: slashToken(line) || "/home",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/home", "/home --json", "/dashboard --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /home only accepts --json.",
    `  Extra arguments: ${args}`,
    "  Try: /home --json",
    "  Search: /help home",
    ""
  ].join("\n");
}
