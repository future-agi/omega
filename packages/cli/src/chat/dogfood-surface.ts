import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { quotedToCopy } from "../copy-line.js";

const CHAT_DOGFOOD_PROTOCOL = "omega-chat-dogfood/v0";
const DOGFOOD_TOKENS = new Set(["/dogfood", "/tty-check", "/dogfood-tty"]);
const DOGFOOD_ALIASES = ["/tty-check", "/dogfood-tty"] as const;
const DOGFOOD_AUTOMATED_EVIDENCE_COMMANDS = [
  "/quickstart --json",
  "/now --json",
  "/activity --json",
  "/actions --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json"
] as const;
const DOGFOOD_MANUAL_IN_CHAT_SCRIPT = [
  "/terminal-setup --json",
  "/quickstart",
  "Ask: respond with one concise sentence, then wait",
  "/activity --json",
  "/queue --json",
  "/actions --json",
  "/copy",
  "/last",
  "/copy-context --json",
  "/handoff --json",
  "/exit"
] as const;
const DOGFOOD_PASS_CRITERIA = [
  "startup/loading state is visible before the first model response",
  "streaming clears transient activity before answer text and does not duplicate final text",
  "statusline/queue state is understandable during and after the turn",
  "after-turn actions expose copy, last response, diff/check, handoff, and recovery paths",
  "manual handoff stays explicit and does not claim live messaging delivery",
  "no secrets, browser auth, shell command, cloud backend, or app delivery starts implicitly"
] as const;
const DOGFOOD_FAILURE_SIGNALS = [
  "blank wait with no loading state",
  "duplicated streamed text or activity line mixed into the answer",
  "unclear queue/recovery state after stop, retry, or provider error",
  "backend-heavy messaging/cloud command shown as a default next step",
  "handoff lacks resume command, manual-paste boundary, or release receipt commands"
] as const;

export type ChatDogfoodStatus =
  | "ready-for-human-pass"
  | "needs-real-provider"
  | "needs-tty"
  | "needs-real-provider-and-tty";

export interface DogfoodSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly isTty: boolean;
  readonly usingReadline: boolean;
  readonly rich: boolean;
  readonly getModel: () => string;
  readonly getProviderId: () => string;
  readonly getTurn: () => number;
  readonly getHistoryMessages: () => number;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatDogfoodReceipt {
  readonly protocol: typeof CHAT_DOGFOOD_PROTOCOL;
  readonly command: "/dogfood";
  readonly aliases: typeof DOGFOOD_ALIASES;
  readonly source: "chat-dogfood-surface";
  readonly invokedAs: string;
  readonly status: ChatDogfoodStatus;
  readonly summary: string;
  readonly session: {
    readonly id: string;
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly model: string;
    readonly providerId: string;
    readonly turns: number;
    readonly historyMessages: number;
  };
  readonly terminal: {
    readonly isTty: boolean;
    readonly usingReadline: boolean;
    readonly rich: boolean;
    readonly realProvider: boolean;
  };
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly automatedEvidence: {
    readonly status: "available";
    readonly scope: "receipt-and-echo-safe";
    readonly commands: typeof DOGFOOD_AUTOMATED_EVIDENCE_COMMANDS;
    readonly cannotProve: readonly ["real-provider-latency", "human-tty-rendering", "live-streaming-feel"];
  };
  readonly manualPass: {
    readonly required: true;
    readonly runCommand: string;
    readonly providerHint: string;
    readonly modelHint: string;
    readonly inChatScript: typeof DOGFOOD_MANUAL_IN_CHAT_SCRIPT;
    readonly passCriteria: typeof DOGFOOD_PASS_CRITERIA;
    readonly failureSignals: typeof DOGFOOD_FAILURE_SIGNALS;
  };
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly startsOAuth: false;
    readonly opensBrowser: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export function createDogfoodSlashCommand<Ctx>(
  input: DogfoodSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/dogfood",
    aliases: [...DOGFOOD_ALIASES],
    summary: "manual real-provider TTY release dogfood checklist",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => DOGFOOD_TOKENS.has(slashToken(line)),
    run: (line) => {
      const workflow = dogfoodWorkflowCockpit(input);
      const parsed = parseDogfoodArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatDogfoodArgumentError(line, parsed.args, parsed.json, workflow));
        return;
      }
      const receipt = buildChatDogfoodReceipt({
        invokedAs: slashToken(line.trim()) ?? "/dogfood",
        workspaceRoot: input.workspaceRoot,
        projectId: input.projectId,
        sessionId: input.sessionId,
        isTty: input.isTty,
        usingReadline: input.usingReadline,
        rich: input.rich,
        model: input.getModel(),
        providerId: input.getProviderId(),
        turns: input.getTurn(),
        historyMessages: input.getHistoryMessages(),
        ...(workflow !== undefined ? { workflow } : {})
      });
      writeOut(input.io, formatChatDogfoodReceipt(receipt, parsed.json));
    }
  };
}

function dogfoodWorkflowCockpit(input: Pick<DogfoodSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

export function buildChatDogfoodReceipt(input: {
  readonly invokedAs?: string;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly isTty: boolean;
  readonly usingReadline: boolean;
  readonly rich: boolean;
  readonly model: string;
  readonly providerId: string;
  readonly turns: number;
  readonly historyMessages: number;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): ChatDogfoodReceipt {
  const realProvider = !["echo", "fixture", "fixture-capture"].includes(input.providerId);
  const ttyReady = input.isTty && input.usingReadline;
  const status = dogfoodStatus(realProvider, ttyReady);
  const providerHint = realProvider ? input.providerId : "<real-provider>";
  const modelHint = realProvider ? input.model : "<real-model>";
  return {
    protocol: CHAT_DOGFOOD_PROTOCOL,
    command: "/dogfood",
    aliases: DOGFOOD_ALIASES,
    source: "chat-dogfood-surface",
    invokedAs: input.invokedAs ?? "/dogfood",
    status,
    summary: dogfoodSummary(status),
    session: {
      id: input.sessionId,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      model: input.model,
      providerId: input.providerId,
      turns: input.turns,
      historyMessages: input.historyMessages
    },
    terminal: {
      isTty: input.isTty,
      usingReadline: input.usingReadline,
      rich: input.rich,
      realProvider
    },
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    automatedEvidence: {
      status: "available",
      scope: "receipt-and-echo-safe",
      commands: DOGFOOD_AUTOMATED_EVIDENCE_COMMANDS,
      cannotProve: ["real-provider-latency", "human-tty-rendering", "live-streaming-feel"]
    },
    manualPass: {
      required: true,
      runCommand: `omega chat --workspace ${shellQuote(input.workspaceRoot)} --session ${shellQuote(`${input.sessionId}-dogfood`)} --backend ${shellQuote(providerHint)} --model ${shellQuote(modelHint)}`,
      providerHint,
      modelHint,
      inChatScript: DOGFOOD_MANUAL_IN_CHAT_SCRIPT,
      passCriteria: DOGFOOD_PASS_CRITERIA,
      failureSignals: DOGFOOD_FAILURE_SIGNALS
    },
    next: [
      "/dogfood --json",
      "/terminal-setup --json",
      "/quickstart",
      "/activity --json",
      "/actions --json",
      "/copy-context --json",
      "/handoff --json"
    ],
    safety: {
      receiptOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      startsServer: false,
      startsOAuth: false,
      opensBrowser: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

export function formatChatDogfoodReceipt(receipt: ChatDogfoodReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ dogfood: receipt })}\n`;
  }
  return [
    "",
    "  dogfood:",
    `    status       ${receipt.status}`,
    `    summary      ${receipt.summary}`,
    ...(receipt.workflow !== undefined ? [`    workflow     ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    run          ${receipt.manualPass.runCommand}`,
    `    script       ${receipt.manualPass.inChatScript.join(" -> ")}`,
    `    pass         ${receipt.manualPass.passCriteria.slice(0, 3).join(" | ")}`,
    `    automated   ${receipt.automatedEvidence.commands.join(" | ")}`,
    "    safety      receipt only; no shell, model turn, network, OAuth, browser, secret read, or write",
    ""
  ].join("\n");
}

function dogfoodStatus(realProvider: boolean, ttyReady: boolean): ChatDogfoodStatus {
  if (realProvider && ttyReady) {
    return "ready-for-human-pass";
  }
  if (!realProvider && !ttyReady) {
    return "needs-real-provider-and-tty";
  }
  return realProvider ? "needs-tty" : "needs-real-provider";
}

function dogfoodSummary(status: ChatDogfoodStatus): string {
  switch (status) {
    case "ready-for-human-pass":
      return "Run the manual TTY script now; this chat has a real provider and readline terminal.";
    case "needs-real-provider":
      return "Automated receipts are available, but release dogfood still needs a non-echo provider.";
    case "needs-tty":
      return "Automated receipts are available, but release dogfood still needs an interactive TTY.";
    case "needs-real-provider-and-tty":
      return "Automated receipts are available, but release dogfood still needs a real provider in an interactive TTY.";
  }
}

function parseDogfoodArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function formatDogfoodArgumentError(
  line: string,
  args: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: slashToken(line.trim()) ?? "/dogfood",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/dogfood", "/dogfood --json", "/tty-check --json"],
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /dogfood only accepts --json.",
    `  Extra arguments: ${args}`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    "  Try: /dogfood --json",
    "  Search: /help dogfood",
    ""
  ].join("\n");
}

function shellQuote(value: string): string {
  return quotedToCopy(value) ?? "VALUE";
}
