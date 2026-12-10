import { CHAT_COMMAND_CENTER_PRIMARY_PATH, CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS } from "./command-center.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";

export const CHAT_RELEASE_PRIORITY_PROTOCOL = "omega-chat-release-priority/v0";

export type ChatReleasePriorityStageId =
  | "onboarding"
  | "required-components"
  | "chat-ux"
  | "slash-commands"
  | "release-proof";

export interface ChatReleasePriorityStage {
  readonly order: number;
  readonly id: ChatReleasePriorityStageId;
  readonly label: string;
  readonly intent: string;
  readonly ownerCommand: string;
  readonly commands: readonly string[];
  readonly doneWhen: string;
  readonly componentIds: readonly string[];
}

export interface ChatReleasePriorityDisplayStage {
  readonly order: number;
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly intent: string;
}

export interface ChatReleasePriorityPlan {
  readonly protocol: typeof CHAT_RELEASE_PRIORITY_PROTOCOL;
  readonly sourceCommand: string;
  readonly policy: "pm-ordered-release-slices";
  readonly summary: string;
  readonly stages: readonly ChatReleasePriorityStage[];
  readonly displayLabels: typeof CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS;
  readonly displayStages: readonly ChatReleasePriorityDisplayStage[];
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly localChatLayerOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export const CHAT_RELEASE_PRIORITY_STAGES = [
  {
    order: 1,
    id: "onboarding",
    label: "First-run setup",
    intent: "load project instructions, inspect setup, bootstrap answers, dry-run/apply reviewed config, then check, verify, and smoke before adding more product surface",
    ownerCommand: "/instructions --json",
    commands: CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS,
    doneWhen: "new users know project instructions, answer bootstrap path, auth/setup blockers, safe write path, verification, smoke, and terminal posture",
    componentIds: ["setup-onboarding", "safety-health"]
  },
  {
    order: 2,
    id: "required-components",
    label: "Required components",
    intent: "wire real local components that help the chat user before adding feature promises",
    ownerCommand: "/components --json",
    commands: ["/components --json", "/capabilities --json", "/tools --json", "/mcp list --json", "/memory --json", "/permissions --json", "/tasks --json"],
    doneWhen: "memory, tools/MCP, realtime, society/tasks, permissions, and handoff have user-visible receipts",
    componentIds: ["tools-mcp-apps", "memory-learning", "realtime-notifications", "society-team", "session-handoff"]
  },
  {
    order: 3,
    id: "chat-ux",
    label: "Chat UX",
    intent: "make the live terminal feel usable: loading, queue, recovery, actions, and handoff",
    ownerCommand: "/activity --json",
    commands: ["/activity --json", "/actions --json", "/status --json", "/terminal-setup --json", "/copy-context --json", "/handoff --json"],
    doneWhen: "active turns have visible progress, recovery, after-turn actions, and manual handoff",
    componentIds: ["command-orientation", "context-workflow", "session-handoff"]
  },
  {
    order: 4,
    id: "slash-commands",
    label: "Slash commands",
    intent: "add and expose commands incrementally only after the core path is coherent",
    ownerCommand: "/commands --json",
    commands: ["/commands --json", "/help --home", "/quickstart", "/platforms --parity --json", "/workflows --json"],
    doneWhen: "commands are discoverable, command-only where expected, and hidden if backend-only",
    componentIds: ["command-orientation"]
  },
  {
    order: 5,
    id: "release-proof",
    label: "Release proof",
    intent: "prove the shippable terminal-chat baseline after onboarding, components, UX, and commands",
    ownerCommand: "/release checklist --json",
    commands: ["/release checklist --json", "/release run --json", "/release evidence --json", "/release package --json", "/release notes --json"],
    doneWhen: "same-day release receipts and handoff evidence are ready for another engineer",
    componentIds: ["session-handoff", "safety-health"]
  }
] as const satisfies readonly ChatReleasePriorityStage[];

export function buildChatReleasePriorityPlan(sourceCommand: string): ChatReleasePriorityPlan {
  return {
    protocol: CHAT_RELEASE_PRIORITY_PROTOCOL,
    sourceCommand,
    policy: "pm-ordered-release-slices",
    summary: "Use this release-v1 operator path: first-run setup, live status, component audit, manual handoff, release readiness, actions.",
    stages: CHAT_RELEASE_PRIORITY_STAGES,
    displayLabels: CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS,
    displayStages: CHAT_COMMAND_CENTER_PRIMARY_PATH,
    next: CHAT_RELEASE_PRIORITY_STAGES.map((stage) => stage.ownerCommand),
    safety: {
      receiptOnly: true,
      commandOnly: true,
      localChatLayerOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

export function formatChatReleasePriorityPath(
  priority: Pick<ChatReleasePriorityPlan, "stages"> & Partial<Pick<ChatReleasePriorityPlan, "displayStages">>,
  separator = " -> "
): string {
  const stages = priority.displayStages ?? priority.stages;
  return stages.map((stage) => `${stage.order}. ${formatChatReleasePriorityLabel(stage.label)}`).join(separator);
}

function formatChatReleasePriorityLabel(label: string): string {
  return label.length === 0 ? label : `${label.slice(0, 1).toUpperCase()}${label.slice(1)}`;
}
