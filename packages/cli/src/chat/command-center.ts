import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";

export interface ChatCommandCenterStage {
  readonly order: number;
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly intent: string;
}

export interface ChatCommandCenterSummary {
  readonly protocol: "omega-chat-command-center/v0";
  readonly sourceCommand: string;
  readonly status: "release-first";
  readonly headline: string;
  readonly nextCommand: string;
  readonly releaseV1NextCommands: typeof CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS;
  readonly primaryPath: readonly ChatCommandCenterStage[];
  readonly componentAuditCommands: readonly string[];
  readonly guideLoop: typeof CHAT_COMMAND_GUIDE_LOOP;
  readonly commandDiscoveryCommands: readonly string[];
  readonly backendBoundary: {
    readonly status: "hidden-by-default";
    readonly summary: string;
    readonly allowedWhen: "explicit-receipt-or-provider-setup";
    readonly hiddenExamples: readonly string[];
    readonly safeLocalAlternatives: readonly string[];
  };
  readonly safety: {
    readonly commandOnly: true;
    readonly localChatLayerOnly: true;
    readonly receiptOnly: true;
    readonly startsModelTurn: false;
    readonly runsShell: false;
    readonly liveNetwork: false;
    readonly writes: false;
  };
}

export const CHAT_COMMAND_GUIDE_LOOP = [
  "/home",
  "/now --json",
  "/quickstart",
  "/commands --json",
  "/help <query>",
  "/actions --json"
] as const;

export const CHAT_COMMAND_GUIDE_LOOP_TOKENS = [
  "/home",
  "/now",
  "/quickstart",
  "/commands",
  "/help",
  "/actions"
] as const;

export const CHAT_COMMAND_START_WORK_HUMAN_OPTIONS = [
  "type a task directly",
  "/ask <question>",
  "/code <task>",
  "/review [scope]",
  "/add <path>"
] as const;

export function formatChatStartWorkHumanOptions(separator = " | "): string {
  return CHAT_COMMAND_START_WORK_HUMAN_OPTIONS.join(separator);
}

export const CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS = [
  "first-run setup",
  "live status",
  "component audit",
  "manual handoff",
  "release readiness",
  "actions"
] as const;

export const CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS = [
  ...CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS,
  "/now --json",
  "/components --json",
  "/copy-context --json",
  "/readiness --json",
  "/release checklist --json",
  "/actions --json"
] as const;

export const CHAT_COMMAND_RELEASE_V1_HUMAN_NEXT_COMMANDS = [
  "/home",
  "/instructions",
  "/onboarding",
  "/setup next",
  "/setup questions",
  "/setup bootstrap --write --yes",
  "/setup plan --answers .omega/setup.answers.json",
  "/setup apply --answers .omega/setup.answers.json --yes",
  "/setup check",
  "/setup verify",
  "/setup smoke",
  "/terminal-setup",
  "/now",
  "/components",
  "/copy-context",
  "/readiness",
  "/release checklist",
  "/actions"
] as const;

const CHAT_COMMAND_HUMAN_DISPLAY_OVERRIDES: Readonly<Record<string, string>> = {
  "/actions --json": "/actions",
  "/agents --json": "/agents",
  "/activity --json": "/activity",
  "/capabilities --json": "/capabilities",
  "/channels --json": "/channels",
  "/commands --json": "/commands",
  "/components --json": "/components",
  "/context --json": "/context",
  "/context next --json": "/context next",
  "/copy-context --json": "/copy-context",
  "/diff --json": "/diff",
  "/debug --json": "/debug",
  "/doctor --json": "/doctor",
  "/framework --json": "/framework",
  "/handoff --json": "/handoff",
  "/health --json": "/health",
  "/history --json": "/history",
  "/home --json": "/home",
  "/instructions --json": "/instructions",
  "/learned --json": "/learned",
  "/mcp list --json": "/mcp list",
  "/memory --json": "/memory",
  "/models --json": "/models",
  "/notifications --json": "/notifications",
  "/now --json": "/now",
  "/onboard --json": "/onboard",
  "/onboarding --json": "/onboarding",
  "/permissions --json": "/permissions",
  "/permissions grants --json": "/permissions grants",
  "/permissions queue --json": "/permissions queue",
  "/prompts --json": "/prompts",
  "/prompts registry --json": "/prompts registry",
  "/queue --json": "/queue",
  "/readiness --json": "/readiness",
  "/realtime --json": "/realtime",
  "/realtime list --json": "/realtime list",
  "/release --json": "/release",
  "/release checklist --json": "/release checklist",
  "/release evidence --json": "/release evidence",
  "/release package --json": "/release package",
  "/redo --json": "/redo",
  "/resources --json": "/resources",
  "/retry --json": "/retry preview",
  "/sandbox --json": "/sandbox",
  "/sessions --json": "/sessions",
  "/summary --json": "/summary",
  "/setup next --json": "/setup next",
  "/setup progress --json": "/setup progress",
  "/setup questions --json": "/setup questions",
  "/setup bootstrap --json": "/setup bootstrap",
  "/setup bootstrap --write --yes --json": "/setup bootstrap --write --yes",
  "/setup plan --answers .omega/setup.answers.json --json": "/setup plan --answers .omega/setup.answers.json",
  "/setup apply --answers .omega/setup.answers.json --yes --json": "/setup apply --answers .omega/setup.answers.json --yes",
  "/setup check --json": "/setup check",
  "/setup verify --json": "/setup verify",
  "/setup smoke --json": "/setup smoke",
  "/society --json": "/society",
  "/status --json": "/status",
  "/tasks --json": "/tasks",
  "/terminal-setup --json": "/terminal-setup",
  "/tools --json": "/tools",
  "/undo --json": "/undo",
  "/why --json": "/why"
};

export function displayChatCommandForHuman(command: string): string {
  return CHAT_COMMAND_HUMAN_DISPLAY_OVERRIDES[command] ?? command;
}

export const CHAT_COMMAND_BACKEND_HIDDEN_TOKENS = [
  "/cloud",
  "/advisor",
  "/install-slack-app",
  "/messaging-setup",
  "/remote-env"
] as const;

export const CHAT_COMMAND_BACKEND_SAFE_LOCAL_ALTERNATIVES = [
  ...CHAT_MANUAL_HANDOFF_COMMANDS
] as const;

export const CHAT_COMMAND_CENTER_PRIMARY_PATH: readonly ChatCommandCenterStage[] = [
  {
    order: 1,
    id: "first-run-setup",
    label: "first-run setup",
    command: "/instructions --json",
    intent: "load project instructions, then finish setup orientation, verification, and terminal UX before model work"
  },
  {
    order: 2,
    id: "live-status",
    label: "live status",
    command: "/now --json",
    intent: "show current turn state, queue posture, and recovery commands"
  },
  {
    order: 3,
    id: "component-audit",
    label: "component audit",
    command: "/components --json",
    intent: "inspect real local memory, tools, realtime, society, tasks, and permissions wiring"
  },
  {
    order: 4,
    id: "manual-handoff",
    label: "manual handoff",
    command: "/copy-context --json",
    intent: "package manual-paste handoff without requiring a cloud messaging backend"
  },
  {
    order: 5,
    id: "release-readiness",
    label: "release readiness",
    command: "/release checklist --json",
    intent: "check same-day release proof status"
  },
  {
    order: 6,
    id: "actions",
    label: "actions",
    command: "/actions --json",
    intent: "choose the next after-turn action without opening the full reference"
  }
];

export function buildCommandCenterSummary(sourceCommand: string): ChatCommandCenterSummary {
  return {
    protocol: "omega-chat-command-center/v0",
    sourceCommand,
    status: "release-first",
    headline: "Start with setup, live status, component audit, handoff, release readiness, and actions before opening the full reference.",
    nextCommand: CHAT_COMMAND_CENTER_PRIMARY_PATH[0]?.command ?? "/onboarding --json",
    releaseV1NextCommands: CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
    primaryPath: CHAT_COMMAND_CENTER_PRIMARY_PATH,
    componentAuditCommands: CHAT_FRAMEWORK_ORGAN_COMMANDS,
    guideLoop: CHAT_COMMAND_GUIDE_LOOP,
    commandDiscoveryCommands: [...CHAT_COMMAND_GUIDE_LOOP, "/commands --all"],
    backendBoundary: {
      status: "hidden-by-default",
      summary: "backend-heavy messaging/cloud/app commands stay hidden until an explicit receipt or provider setup asks for them",
      allowedWhen: "explicit-receipt-or-provider-setup",
      hiddenExamples: CHAT_COMMAND_BACKEND_HIDDEN_TOKENS,
      safeLocalAlternatives: CHAT_COMMAND_BACKEND_SAFE_LOCAL_ALTERNATIVES
    },
    safety: {
      commandOnly: true,
      localChatLayerOnly: true,
      receiptOnly: true,
      startsModelTurn: false,
      runsShell: false,
      liveNetwork: false,
      writes: false
    }
  };
}
