import {
  CHAT_COMMAND_GUIDE_LOOP,
  CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
  CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS,
  displayChatCommandForHuman
} from "./command-center.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";
import { type ChatWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";

const CHAT_RELEASE_V1_COMPONENT_AUDIT_COMMANDS = [
  "/memory --json",
  "/capabilities --json",
  "/tools --json",
  "/mcp list --json",
  "/realtime --json",
  "/society --json",
  "/tasks --json",
  "/permissions --json",
  "/components --json",
  "/framework --json",
  "/health --json"
] as const satisfies readonly (typeof CHAT_FRAMEWORK_ORGAN_COMMANDS)[number][];

export interface ChatReleaseV1QuickstartSection {
  readonly title: string;
  readonly intent: string;
  readonly commands: readonly string[];
  readonly displayCommands: readonly string[];
}

export interface ChatReleaseV1QuickstartLaunchpad {
  readonly start: readonly ["/home", "/now --json"];
  readonly newProject: readonly ["/instructions --json", "/onboarding --json", "/setup verify --json"];
  readonly stuckTerminal: readonly ["/now --json", "/activity --json", "/queue --json"];
  readonly shipPath: readonly ["/components --json", "/copy-context --json", "/release checklist --json", "/actions --json"];
  readonly backendBoundary: "manual-handoff-first";
}

export interface ChatReleaseV1Quickstart {
  readonly protocol: "omega-chat-quickstart/v1";
  readonly modelTurn: false;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly title: "Omega chat release-v1 quickstart";
  readonly summary: string;
  readonly priority: typeof CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS;
  readonly displayPriority: typeof CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS;
  readonly guideLoop: typeof CHAT_COMMAND_GUIDE_LOOP;
  readonly humanGuideLoop: readonly string[];
  readonly launchpad: ChatReleaseV1QuickstartLaunchpad;
  readonly sections: readonly ChatReleaseV1QuickstartSection[];
  readonly deliveryBoundary: {
    readonly defaultMessagingDelivery: "manual-paste";
    readonly liveMessagingDelivery: "external-setup-required";
    readonly backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup";
  };
  readonly next: typeof CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS;
  readonly safety: {
    readonly commandOnly: true;
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export function buildReleaseV1Quickstart(workflow?: ChatWorkflowCockpitSummary): ChatReleaseV1Quickstart {
  return {
    protocol: "omega-chat-quickstart/v1",
    modelTurn: false,
    ...(workflow !== undefined ? { workflow } : {}),
    title: "Omega chat release-v1 quickstart",
    summary: "First five minutes: finish first-run setup, inspect live status, verify the component audit, package manual handoff, check release readiness, then choose actions.",
    priority: CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS,
    displayPriority: CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS,
    guideLoop: CHAT_COMMAND_GUIDE_LOOP,
    humanGuideLoop: CHAT_COMMAND_GUIDE_LOOP.map(displayChatCommandForHuman),
    launchpad: {
      start: ["/home", "/now --json"],
      newProject: ["/instructions --json", "/onboarding --json", "/setup verify --json"],
      stuckTerminal: ["/now --json", "/activity --json", "/queue --json"],
      shipPath: ["/components --json", "/copy-context --json", "/release checklist --json", "/actions --json"],
      backendBoundary: "manual-handoff-first"
    },
    sections: [
      releaseV1QuickstartSection({
        title: "First-run setup",
        intent: "read instructions, inspect setup, bootstrap answers, dry-run/apply reviewed config, then check, verify, and smoke before model work or app delivery",
        commands: CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS
      }),
      releaseV1QuickstartSection({
        title: "Live status",
        intent: "inspect current turn state, terminal posture, queue, and recovery receipts",
        commands: ["/now --json", "/activity --json", "/queue --json", "/status --json", "/terminal-setup --json"]
      }),
      releaseV1QuickstartSection({
        title: "Component audit",
        intent: "verify memory, tools/MCP, realtime, society/tasks, permissions, components, framework, and health as local receipts",
        commands: CHAT_RELEASE_V1_COMPONENT_AUDIT_COMMANDS
      }),
      releaseV1QuickstartSection({
        title: "Manual handoff",
        intent: "prepare manual-paste handoff, resumable session receipt, channel status, and notification posture without claiming live backend delivery",
        commands: CHAT_MANUAL_HANDOFF_COMMANDS
      }),
      releaseV1QuickstartSection({
        title: "Release readiness",
        intent: "inspect checklist, readiness, persisted evidence, package receipts, and the required real-provider TTY dogfood gate",
        commands: ["/release checklist --json", "/readiness --json", "/release evidence --json", "/release package --json", "/dogfood --json"]
      }),
      releaseV1QuickstartSection({
        title: "Start Work",
        intent: "start useful model work after setup is understood, or add file context first",
        commands: ["/ask <question>", "/code <task>", "/review [scope]", "/add <path>"]
      }),
      releaseV1QuickstartSection({
        title: "Actions",
        intent: "choose first-run and after-turn shortcuts, response capture, live status, context moves, local checks, diff review, release checklist, and handoff",
        commands: ["/actions --json", "/copy", "/last", "/now --json", "/context next --json", "/diff --json", "/test [command]", "/release checklist --json", "/handoff --json"]
      }),
      releaseV1QuickstartSection({
        title: "Command help",
        intent: "search commands only after the core path is visible",
        commands: [...CHAT_COMMAND_GUIDE_LOOP, "/commands --all"]
      })
    ],
    deliveryBoundary: {
      defaultMessagingDelivery: "manual-paste",
      liveMessagingDelivery: "external-setup-required",
      backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup"
    },
    next: CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
    safety: {
      commandOnly: true,
      receiptOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function releaseV1QuickstartSection(input: {
  readonly title: string;
  readonly intent: string;
  readonly commands: readonly string[];
}): ChatReleaseV1QuickstartSection {
  return {
    ...input,
    displayCommands: input.commands.map(displayChatCommandForHuman)
  };
}

export function renderReleaseV1Quickstart(options: {
  readonly json: boolean;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const quickstart = buildReleaseV1Quickstart(options.workflow);
  if (options.json) {
    // The machine contract is unchanged: the full section catalog stays behind --json.
    return `${JSON.stringify({ quickstart })}\n`;
  }
  return [
    "",
    "  Omega chat quickstart:",
    "  Type what you want in plain words — Omega does the work.",
    "  /init         scan this project and inspect its structure",
    "  /getstarted   set up a model (guided first-run wizard)",
    "  /help         see all commands",
    ""
  ].join("\n");
}
