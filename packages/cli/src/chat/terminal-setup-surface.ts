import {
  describeTerminalInputLayer,
  resolveTerminalInputLayer,
  terminalAcceptsKeyboardInput,
  type ChatTerminalInputLayer
} from "./terminal-input-layer.js";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  ACTIVITY_ALIASES,
  ACTIVITY_FRAME_SEQUENCE,
  ACTIVITY_STOP_COMMANDS
} from "./activity-surface.js";
import { CHAT_HOME_SHORTCUTS, type ChatHomeShortcut } from "./home-shortcuts.js";
import type { ChatOperatorSnapshot } from "./operator-state.js";
import {
  buildChatReleasePriorityPlan,
  type ChatReleasePriorityPlan
} from "./release-priority.js";
import {
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_COMMAND_REFERENCE,
  CHAT_SETUP_DELIVERY_BOUNDARY,
  CHAT_SETUP_FIRST_RUN_STAGES,
  CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
  CHAT_SETUP_RELEASE_COMMAND,
  CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS,
  CHAT_SETUP_SMOKE_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND,
  type ChatSetupFirstRunStage,
  type ChatSetupCommandReference,
  type ChatSetupDeliveryBoundary
} from "./setup-wizard.js";
import {
  CHAT_TERMINAL_COMMAND_REFERENCE,
  type ChatTerminalCommandReference
} from "./terminal-command-reference.js";
import {
  formatPostTurnActionFooter,
  POST_TURN_ACTION_COMMANDS,
  TURN_ACTION_ALIASES
} from "./turn-actions-surface.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const TERMINAL_SETUP_PROTOCOL = "omega-chat-terminal-setup/v0";
const TERMINAL_FIRST_RUN_PATH_PROTOCOL = "omega-chat-terminal-first-run-path/v0";
const TERMINAL_FIRST_RUN_SUMMARY_PROTOCOL = "omega-chat-terminal-first-run-summary/v0";
const TERMINAL_BACKEND_BOUNDARY_PROTOCOL = "omega-chat-terminal-backend-boundary/v0";
const TERMINAL_SETUP_HEALTH_PROTOCOL = "omega-chat-terminal-setup-health/v0";

const TERMINAL_ACTIVITY_PHASES = ["waiting", "thinking", "tool", "composing", "retrying", "blocked"] as const;
const TERMINAL_ACTIVITY_STATES = ["queued", "running", "streaming", "blocked"] as const;

export type ChatTerminalSetupStatus = "interactive" | "non-interactive";

export interface ChatTerminalSetupReceipt {
  readonly protocol: typeof TERMINAL_SETUP_PROTOCOL;
  readonly generatedAt?: string;
  readonly status: ChatTerminalSetupStatus;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly terminal: {
    readonly isTty: boolean;
    readonly usingReadline: boolean;
    readonly inputLayer?: ChatTerminalInputLayer;
    readonly shell?: string;
    readonly shellName?: string;
    readonly term?: string;
    readonly colorTerm?: string;
    readonly termProgram?: string;
  };
  readonly rendering: {
    readonly rich: boolean;
    readonly theme: ChatOperatorSnapshot["theme"];
    readonly rawMode: boolean;
    readonly statusline: boolean;
  };
  readonly input: {
    readonly keymap: ChatOperatorSnapshot["keymap"];
    readonly vimMode: boolean;
    readonly restoredHistoryEntries: number;
  };
  readonly activity: ChatTerminalActivitySetup;
  readonly actions: ChatTerminalActionsSetup;
  readonly setupHealth: ChatTerminalSetupHealth;
  readonly firstRunPath: ChatTerminalFirstRunPath;
  readonly firstRunPathSummary: ChatTerminalFirstRunPathSummary;
  readonly priority: ChatReleasePriorityPlan;
  readonly releaseV1PriorityOrder: ChatReleasePriorityPlan;
  readonly backendBoundaryPolicy: ChatTerminalBackendBoundary;
  readonly shortcuts: readonly ChatHomeShortcut[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandExecution: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly commands: {
    readonly bootstrap: readonly string[];
    readonly verify: readonly string[];
    readonly tune: readonly string[];
    readonly help: readonly string[];
  };
  readonly firstRunStages: readonly ChatSetupFirstRunStage[];
  readonly commandReference: ChatTerminalCommandReference;
  readonly setupCommandReference: ChatSetupCommandReference;
  readonly next: readonly string[];
}

export interface ChatTerminalFirstRunStep {
  readonly order: number;
  readonly id:
    | "project-instructions"
    | "model-auth"
    | "setup-questions"
    | "confirmed-config"
    | "local-checks"
    | "component-receipts"
    | "realtime-status"
    | "messaging-handoff";
  readonly label: string;
  readonly command: string;
  readonly detail: string;
  readonly localCommands: readonly string[];
  readonly boundary: "local-receipt" | "confirmed-local-write" | "external-hidden" | "manual-receipt";
}

export type ChatTerminalFirstRunSummaryStepState = "next" | "pending";

export interface ChatTerminalFirstRunSummaryStep {
  readonly order: number;
  readonly id: ChatTerminalFirstRunStep["id"];
  readonly label: string;
  readonly state: ChatTerminalFirstRunSummaryStepState;
  readonly command: string;
  readonly copyableCommand?: string;
  readonly boundary: ChatTerminalFirstRunStep["boundary"];
  readonly detail: string;
}

export interface ChatTerminalBackendBoundary {
  readonly protocol: typeof TERMINAL_BACKEND_BOUNDARY_PROTOCOL;
  readonly disposition: "manual-external-only";
  readonly defaultMessagingDelivery: ChatSetupDeliveryBoundary["defaultMessagingDelivery"];
  readonly liveMessagingDelivery: ChatSetupDeliveryBoundary["liveMessagingDelivery"];
  readonly backendRequiredDelivery: ChatSetupDeliveryBoundary["backendRequiredDelivery"];
  readonly hiddenBackendCommands: readonly string[];
  readonly explicitSetupCommands: readonly string[];
  readonly safety: {
    readonly noCloudImplementation: true;
    readonly noBackendProvisioning: true;
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly liveSmokeRequiresExplicitFlag: "--live";
  };
}

export interface ChatTerminalFirstRunPathSummary {
  readonly protocol: typeof TERMINAL_FIRST_RUN_SUMMARY_PROTOCOL;
  readonly mode: "terminal-first-run";
  readonly status: "ready";
  readonly nextCommand: string;
  readonly copyableNextCommand: string;
  readonly steps: readonly ChatTerminalFirstRunSummaryStep[];
  readonly releaseBoundary: ChatSetupDeliveryBoundary;
  readonly backendBoundary: ChatTerminalBackendBoundary;
  readonly safety: {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatTerminalSetupHealth {
  readonly protocol: typeof TERMINAL_SETUP_HEALTH_PROTOCOL;
  readonly status: "ready" | "limited-terminal";
  readonly terminalStatus: ChatTerminalSetupStatus;
  readonly setupComplete: false;
  readonly nextAction: string;
  readonly nextCommand: string;
  readonly copyableNextCommand: string;
  readonly orderedPath: readonly string[];
  readonly summary: string;
  readonly safety: {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatTerminalFirstRunPath {
  readonly protocol: typeof TERMINAL_FIRST_RUN_PATH_PROTOCOL;
  readonly mode: "terminal-first-run";
  readonly steps: readonly ChatTerminalFirstRunStep[];
  readonly visibleSafeLocalCommands: readonly string[];
  readonly confirmedWriteCommands: readonly string[];
  readonly hiddenBackendCommands: readonly string[];
  readonly deliveryBoundary: ChatSetupDeliveryBoundary;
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

export interface ChatTerminalActionsSetup {
  readonly protocol: "omega-chat-terminal-actions/v0";
  readonly command: "/actions --json";
  readonly aliases: typeof TURN_ACTION_ALIASES;
  readonly footer: string;
  readonly commands: typeof POST_TURN_ACTION_COMMANDS;
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export interface ChatTerminalActivitySetup {
  readonly protocol: "omega-chat-terminal-activity/v0";
  readonly command: "/activity --json";
  readonly aliases: typeof ACTIVITY_ALIASES;
  readonly indicator: {
    readonly enabled: boolean;
    readonly rendering: "transient-single-line";
    readonly frameSequence: typeof ACTIVITY_FRAME_SEQUENCE;
    readonly clearsBeforeStreamingText: true;
  };
  readonly phases: typeof TERMINAL_ACTIVITY_PHASES;
  readonly states: typeof TERMINAL_ACTIVITY_STATES;
  readonly activeTurnInput: {
    readonly stopCommands: typeof ACTIVITY_STOP_COMMANDS;
    readonly commandOnlySlashDrainsAfterTurn: true;
    readonly promptTextQueuesAfterTurn: true;
    readonly modelTurnSlashQueuesAfterTurn: true;
    readonly unknownSlashQueuesAfterTurn: true;
  };
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export interface TerminalSetupSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly isTty: boolean;
  readonly usingReadline: boolean;
  /**
   * OMEGA-QA-042 — the layer that actually reads keystrokes. The Ink TUI passes "ink"; line mode
   * leaves it unset and the readline probe answers as before.
   */
  readonly inputLayer?: ChatTerminalInputLayer;
  readonly env: NodeJS.ProcessEnv;
  readonly getRichRendering: () => boolean;
  readonly activityIndicatorEnabled?: boolean;
  readonly getOperator: () => ChatOperatorSnapshot;
  readonly restoredInputHistoryEntries?: number;
  readonly generatedAt?: string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createTerminalSetupSlashCommand<Ctx>(
  input: TerminalSetupSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/terminal-setup",
    aliases: ["/shell-setup"],
    summary: "terminal integration status and setup commands",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseTerminalSetupArgs(line, input.json);
      const workflow = terminalSetupWorkflowCockpit(input);
      if (!parsed.ok) {
        writeOut(input.io, formatTerminalSetupArgumentError(parsed.token, parsed.args, parsed.json, workflow));
        return;
      }
      writeOut(input.io, formatTerminalSetupReceipt(buildTerminalSetupReceipt(input), parsed.json));
    }
  };
}

export function buildTerminalSetupReceipt(input: TerminalSetupSlashCommandInput): ChatTerminalSetupReceipt {
  const shell = cleanEnvValue(input.env.SHELL);
  const term = cleanEnvValue(input.env.TERM);
  const colorTerm = cleanEnvValue(input.env.COLORTERM);
  const termProgram = cleanEnvValue(input.env.TERM_PROGRAM);
  const operator = input.getOperator();
  const firstRunPath = buildTerminalFirstRunPath();
  const firstRunPathSummary = buildTerminalFirstRunPathSummary(firstRunPath);
  // OMEGA-QA-042 — report the capability the session HAS, not whether readline happens to own it.
  const inputLayer = resolveTerminalInputLayer(input);
  const terminalStatus = terminalAcceptsKeyboardInput(inputLayer) ? "interactive" : "non-interactive";
  const releaseV1PriorityOrder = buildChatReleasePriorityPlan("/terminal-setup --json");
  const richRendering = input.getRichRendering();
  const workflow = terminalSetupWorkflowCockpit(input);
  return {
    protocol: TERMINAL_SETUP_PROTOCOL,
    ...(input.generatedAt !== undefined ? { generatedAt: input.generatedAt } : {}),
    status: terminalStatus,
    ...(workflow !== undefined ? { workflow } : {}),
    terminal: {
      isTty: input.isTty,
      usingReadline: input.usingReadline,
      inputLayer,
      ...(shell !== undefined ? { shell, shellName: shellName(shell) } : {}),
      ...(term !== undefined ? { term } : {}),
      ...(colorTerm !== undefined ? { colorTerm } : {}),
      ...(termProgram !== undefined ? { termProgram } : {})
    },
    rendering: {
      rich: richRendering,
      theme: operator.theme,
      rawMode: operator.rawMode,
      statusline: operator.statusline
    },
    input: {
      keymap: operator.keymap,
      vimMode: operator.vimMode,
      restoredHistoryEntries: Math.max(0, Math.floor(input.restoredInputHistoryEntries ?? 0))
    },
    activity: buildTerminalActivitySetup(input.activityIndicatorEnabled ?? (input.isTty && richRendering)),
    actions: buildTerminalActionsSetup(),
    setupHealth: buildTerminalSetupHealth(terminalStatus, firstRunPathSummary),
    firstRunPath,
    firstRunPathSummary,
    priority: releaseV1PriorityOrder,
    releaseV1PriorityOrder,
    backendBoundaryPolicy: firstRunPathSummary.backendBoundary,
    shortcuts: CHAT_HOME_SHORTCUTS,
    safety: {
      receiptOnly: true,
      commandExecution: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    commands: {
      bootstrap: ["/setup questions --json", CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, CHAT_SETUP_APPLY_COMMAND, "/setup wizard", "/setup bootstrap --json"],
      verify: ["/setup progress --json", "/setup check --json", CHAT_SETUP_VERIFY_COMMAND, CHAT_SETUP_SMOKE_COMMAND, CHAT_SETUP_MANUAL_HANDOFF_COMMAND, "/readiness --json", CHAT_SETUP_RELEASE_COMMAND, ...CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS],
      // Vim keys are a full-screen terminal setting (line mode has no vim editing and refuses `/vim on`).
      tune: ["/theme auto|plain|color", "/raw on|off", "/statusline on|off", "/vim on|off (full-screen terminal)"],
      help: ["/quickstart", "/activity --json", "/actions --json", "/instructions --json", ...CHAT_SETUP_COMMAND_REFERENCE.nextEntrypoints, "/help setup", "/help operator", "omega chat --help"]
    },
    firstRunStages: CHAT_SETUP_FIRST_RUN_STAGES,
    commandReference: CHAT_TERMINAL_COMMAND_REFERENCE,
    setupCommandReference: CHAT_SETUP_COMMAND_REFERENCE,
    next: ["/instructions --json", "/onboarding --json", "/setup progress --json", "/setup check --json", CHAT_SETUP_VERIFY_COMMAND, CHAT_SETUP_SMOKE_COMMAND, CHAT_SETUP_MANUAL_HANDOFF_COMMAND, "/readiness --json"]
  };
}

export function formatTerminalSetupReceipt(receipt: ChatTerminalSetupReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ terminalSetup: receipt })}\n`;
  }
  // Human view: is this terminal OK, plus how to tune it. The full posture report (TERM/COLORTERM,
  // first-run path, backend boundary, command reference) stays in --json only.
  const terminalLine = describeTerminalInputLayer(
    receipt.terminal.inputLayer ?? (receipt.status === "interactive" ? "readline" : "none")
  );
  return [
    "",
    "  Terminal setup",
    `    ${terminalLine}`,
    `    Shell: ${receipt.terminal.shellName ?? "unknown"} · theme ${receipt.rendering.theme} · keymap ${receipt.input.keymap}`,
    "    Tune it: /theme auto|plain|color · /statusline on|off · vim keys: /vim on in the full-screen terminal",
    `    Next: ${receipt.setupHealth.copyableNextCommand}`,
    "    Nothing was changed by this command. Details: /terminal-setup --json",
    ""
  ].join("\n");
}

function terminalSetupWorkflowCockpit(input: Pick<TerminalSetupSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function buildTerminalActionsSetup(): ChatTerminalActionsSetup {
  return {
    protocol: "omega-chat-terminal-actions/v0",
    command: "/actions --json",
    aliases: TURN_ACTION_ALIASES,
    footer: formatPostTurnActionFooter(),
    commands: POST_TURN_ACTION_COMMANDS,
    safety: {
      receiptOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

function buildTerminalFirstRunPath(): ChatTerminalFirstRunPath {
  return {
    protocol: TERMINAL_FIRST_RUN_PATH_PROTOCOL,
    mode: "terminal-first-run",
    steps: [
      {
        order: 1,
        id: "project-instructions",
        label: "project instructions",
        command: "/instructions --json",
        detail: "load setup-config and repo instruction files before provider/auth, setup, or release work",
        localCommands: ["/instructions --json", "/project-instructions --json", "/rules --json"],
        boundary: "local-receipt"
      },
      {
        order: 2,
        id: "model-auth",
        label: "model/auth",
        command: "/onboarding --json",
        detail: "select provider/model, inspect auth, and review the first safe setup action; provider credential setup remains external",
        localCommands: ["/onboarding --json", "/setup questions --json", CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND],
        boundary: "local-receipt"
      },
      {
        order: 3,
        id: "setup-questions",
        label: "project context",
        command: "/setup questions --json",
        detail: "answer concrete setup questions before choosing a confirmed write path",
        localCommands: ["/setup questions --json", "/setup bootstrap --json", CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND],
        boundary: "local-receipt"
      },
      {
        order: 4,
        id: "confirmed-config",
        label: "memory/transparency",
        command: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
        detail: "write the no-secret answer file, review the plan, then apply local project config with explicit confirmation",
        localCommands: [CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, CHAT_SETUP_APPLY_COMMAND, "/setup wizard"],
        boundary: "confirmed-local-write"
      },
      {
        order: 5,
        id: "local-checks",
        label: "local checks",
        command: "/setup check --json",
        detail: "run deterministic setup check, safety verification, and no-secret smoke receipts",
        localCommands: ["/setup check --json", CHAT_SETUP_VERIFY_COMMAND, CHAT_SETUP_SMOKE_COMMAND],
        boundary: "local-receipt"
      },
      {
        order: 6,
        id: "component-receipts",
        label: "components",
        command: "/capabilities --json",
        detail: "inspect memory, tools, MCP, permissions, and task receipts without backend work",
        localCommands: ["/memory --json", "/capabilities --json", "/permissions --json", "/tasks --json"],
        boundary: "local-receipt"
      },
      {
        order: 7,
        id: "realtime-status",
        label: "realtime/status",
        command: "/activity --json",
        detail: "show local loading, queue, retry, realtime, and notification receipts",
        localCommands: ["/activity --json", "/realtime --json", "/notifications --json"],
        boundary: "local-receipt"
      },
      {
        order: 8,
        id: "messaging-handoff",
        label: "messaging handoff",
        command: CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
        detail: "manual-paste handoff only; live delivery is external-setup-required",
        localCommands: [CHAT_SETUP_MANUAL_HANDOFF_COMMAND, "/channels --json", "/handoff --json"],
        boundary: "manual-receipt"
      }
    ],
    visibleSafeLocalCommands: [
      "/instructions --json",
      "/onboarding --json",
      "/setup questions --json",
      "/setup bootstrap --json",
      CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
      "/setup check --json",
      CHAT_SETUP_VERIFY_COMMAND,
      CHAT_SETUP_SMOKE_COMMAND,
      "/activity --json",
      CHAT_SETUP_MANUAL_HANDOFF_COMMAND
    ],
    confirmedWriteCommands: [CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, CHAT_SETUP_APPLY_COMMAND, "/setup wizard"],
    hiddenBackendCommands: CHAT_SETUP_DELIVERY_BOUNDARY.hiddenBackendCommands,
    deliveryBoundary: CHAT_SETUP_DELIVERY_BOUNDARY,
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

function buildTerminalFirstRunPathSummary(path: ChatTerminalFirstRunPath): ChatTerminalFirstRunPathSummary {
  const nextCommand = path.steps[0]?.command ?? "/instructions --json";
  return {
    protocol: TERMINAL_FIRST_RUN_SUMMARY_PROTOCOL,
    mode: "terminal-first-run",
    status: "ready",
    nextCommand,
    copyableNextCommand: nextCommand,
    steps: path.steps.map((step, index) => ({
      order: step.order,
      id: step.id,
      label: step.label,
      state: index === 0 ? "next" : "pending",
      command: step.command,
      ...(index === 0 ? { copyableCommand: step.command } : {}),
      boundary: step.boundary,
      detail: step.detail
    })),
    releaseBoundary: path.deliveryBoundary,
    backendBoundary: {
      protocol: TERMINAL_BACKEND_BOUNDARY_PROTOCOL,
      disposition: "manual-external-only",
      defaultMessagingDelivery: path.deliveryBoundary.defaultMessagingDelivery,
      liveMessagingDelivery: path.deliveryBoundary.liveMessagingDelivery,
      backendRequiredDelivery: path.deliveryBoundary.backendRequiredDelivery,
      hiddenBackendCommands: path.deliveryBoundary.hiddenBackendCommands,
      explicitSetupCommands: ["omega setup", "/login --json"],
      safety: {
        noCloudImplementation: true,
        noBackendProvisioning: true,
        receiptOnly: true,
        commandsNotExecuted: true,
        liveSmokeRequiresExplicitFlag: "--live"
      }
    },
    safety: {
      deterministic: true,
      receiptOnly: true,
      commandsNotExecuted: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildTerminalSetupHealth(
  terminalStatus: ChatTerminalSetupStatus,
  summary: ChatTerminalFirstRunPathSummary
): ChatTerminalSetupHealth {
  return {
    protocol: TERMINAL_SETUP_HEALTH_PROTOCOL,
    status: terminalStatus === "interactive" ? "ready" : "limited-terminal",
    terminalStatus,
    setupComplete: false,
    nextAction: `${summary.steps[0]?.label ?? "onboarding"} -> ${summary.copyableNextCommand}`,
    nextCommand: summary.nextCommand,
    copyableNextCommand: summary.copyableNextCommand,
    orderedPath: summary.steps.map((step) => step.command),
    summary: "Start with project instructions, then onboarding, setup questions, reviewed local config, local checks, component receipts, realtime status, and manual messaging handoff.",
    safety: {
      deterministic: true,
      receiptOnly: true,
      commandsNotExecuted: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildTerminalActivitySetup(enabled: boolean): ChatTerminalActivitySetup {
  return {
    protocol: "omega-chat-terminal-activity/v0",
    command: "/activity --json",
    aliases: ACTIVITY_ALIASES,
    indicator: {
      enabled,
      rendering: "transient-single-line",
      frameSequence: ACTIVITY_FRAME_SEQUENCE,
      clearsBeforeStreamingText: true
    },
    phases: TERMINAL_ACTIVITY_PHASES,
    states: TERMINAL_ACTIVITY_STATES,
    activeTurnInput: {
      stopCommands: ACTIVITY_STOP_COMMANDS,
      commandOnlySlashDrainsAfterTurn: true,
      promptTextQueuesAfterTurn: true,
      modelTurnSlashQueuesAfterTurn: true,
      unknownSlashQueuesAfterTurn: true
    },
    safety: {
      receiptOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

function cleanEnvValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function shellName(shell: string): string {
  const tail = shell.split("/").filter(Boolean).at(-1);
  return tail !== undefined && tail.length > 0 ? tail : shell;
}

function parseTerminalSetupArgs(line: string, globalJson: boolean): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    token: slashToken(line) || "/terminal-setup",
    args: args.join(" "),
    json
  };
}

function formatTerminalSetupArgumentError(
  token: string,
  args: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const helpToken = token.slice(1);
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${token} ${args}` : token,
        token,
        reason: "invalid-arguments",
        ...(args.length > 0 ? { args } : {}),
        commandReference: CHAT_TERMINAL_COMMAND_REFERENCE,
        safeNextCommands: CHAT_TERMINAL_COMMAND_REFERENCE.safeNextCommands,
        ...(workflow !== undefined ? { workflow } : {}),
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`,
          safeCommands: CHAT_TERMINAL_COMMAND_REFERENCE.safeNextCommands
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} doesn't take arguments.`,
    `  Try: ${token}`,
    `  (add --json for machine-readable output) · /help ${helpToken}`,
    ""
  ].join("\n");
}
