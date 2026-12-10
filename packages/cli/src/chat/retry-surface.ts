import type { Message } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { oneLine, truncateText, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const RETRY_PROTOCOL = "omega-chat-retry/v0";
const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
export const CHAT_FAILURE_RECOVERY_COMMANDS = [
  "/retry",
  "/retry --json",
  "/history --json",
  "/last",
  "/rewind 1 --json",
  "/status --json",
  "/activity --json",
  "/now --json"
] as const;

export interface RetrySlashContext {
  pendingTurnInput: string | undefined;
}

export interface RetrySlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getHistory: () => readonly Message[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatRetryRecoveryCard {
  readonly protocol: "omega-chat-retry-recovery-card/v0";
  readonly title: "Retry recovery";
  readonly state: "preview" | "queued";
  readonly target: {
    readonly turn: number;
    readonly historyIndex: number;
    readonly chars: number;
    readonly excerpt: string;
  };
  readonly primary: {
    readonly command: "/retry";
    readonly detail: "start a fresh model turn from this target";
    readonly startsModelTurn: true;
  };
  readonly preview: {
    readonly command: "/retry --json";
    readonly detail: "show the replay target without starting a model turn";
    readonly startsModelTurn: false;
  };
  readonly inspect: readonly ["/history --json", "/last", "/status --json", "/activity --json", "/now --json"];
  readonly editHistory: "/rewind 1 --json";
  readonly automaticReplay: false;
  readonly safety: {
    readonly runsShell: false;
    readonly liveNetwork: false;
    readonly writesWorkspace: false;
    readonly readsWorkspace: false;
    readonly readsSecrets: false;
  };
}

export interface ChatRetryReceipt {
  readonly protocol: typeof RETRY_PROTOCOL;
  readonly command: "/retry";
  readonly invokedAs: string;
  readonly ok: true;
  readonly status: "preview" | "queued";
  readonly mode: "latest-user-turn";
  readonly replay: {
    readonly historyIndex: number;
    readonly turn: number;
    readonly chars: number;
    readonly excerpt: string;
    readonly promptIncluded: false;
  };
  readonly execution: {
    readonly modelTurn: boolean;
    readonly pendingTurnQueued: boolean;
    readonly historyMutation: "append-new-attempt";
  };
  readonly safety: ChatRetryRecoveryCard["safety"];
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly recovery: {
    readonly afterFailure: true;
    readonly summary: string;
    readonly commands: typeof CHAT_FAILURE_RECOVERY_COMMANDS;
    readonly commandOnlyPreview: "/retry --json";
    readonly card: ChatRetryRecoveryCard;
  };
  readonly next: typeof CHAT_FAILURE_RECOVERY_COMMANDS;
}

export function createRetrySlashCommand<Ctx extends RetrySlashContext>(
  input: RetrySlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/retry",
    aliases: ["/again", "/rerun", "/regenerate"],
    summary: "rerun the latest user request as a new model turn",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/retry", "/again", "/rerun", "/regenerate"].includes(slashToken(line)),
    run: (line, ctx) => {
      const parsed = parseRetryArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatRetryArgumentError(parsed));
        return;
      }
      const workflow = input.getLastWorkflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
        : undefined;
      const target = latestUserTurn(input.getHistory());
      if (target === undefined) {
        writeOut(input.io, formatRetryUnavailable(parsed, workflow));
        return;
      }
      const receipt = buildRetryReceipt(parsed, target, parsed.preview ? "preview" : "queued", workflow);
      if (!parsed.preview) ctx.pendingTurnInput = target.prompt;
      if (parsed.json) {
        writeOut(input.io, `${JSON.stringify({ retry: receipt })}\n`);
        return;
      }
      writeOut(input.io, formatRetryQueuedHuman(receipt));
    }
  };
}

type ParsedRetryArgs =
  | { readonly ok: true; readonly input: string; readonly invokedAs: string; readonly args: readonly string[]; readonly json: boolean; readonly preview: boolean }
  | { readonly ok: false; readonly input: string; readonly invokedAs: string; readonly args: readonly string[]; readonly json: boolean; readonly reason: "invalid-arguments" };

function parseRetryArgs(line: string, globalJson: boolean): ParsedRetryArgs {
  const input = line.trim();
  const invokedAs = slashToken(input) || "/retry";
  const args = input.split(/\s+/).slice(1);
  let start = 0;
  let end = args.length;
  let json = globalJson;
  let preview = false;
  while (start < end && args[start] === "--json") {
    json = true;
    preview = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    preview = true;
    end -= 1;
  }
  const values = args.slice(start, end);
  if (values.length > 0) {
    return { ok: false, input, invokedAs, args, json, reason: "invalid-arguments" };
  }
  return { ok: true, input, invokedAs, args, json, preview };
}

interface RetryTarget {
  readonly historyIndex: number;
  readonly turn: number;
  readonly prompt: string;
}

function latestUserTurn(history: readonly Message[]): RetryTarget | undefined {
  let turn = history.filter((message) => message.role === "user").length;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message?.role !== "user") {
      continue;
    }
    const prompt = messageContentToPrompt(message.content);
    if (prompt.trim().length === 0) {
      turn -= 1;
      continue;
    }
    return { historyIndex: index + 1, turn, prompt };
  }
  return undefined;
}

function messageContentToPrompt(content: Message["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

function buildRetryReceipt(
  parsed: Extract<ParsedRetryArgs, { ok: true }>,
  target: RetryTarget,
  status: "preview" | "queued",
  workflow?: ChatWorkflowCockpitSummary
): ChatRetryReceipt {
  const excerpt = truncateText(oneLine(target.prompt), 160);
  const safety = {
    runsShell: false,
    liveNetwork: false,
    writesWorkspace: false,
    readsWorkspace: false,
    readsSecrets: false
  } as const;
  const recoveryCard: ChatRetryRecoveryCard = {
    protocol: "omega-chat-retry-recovery-card/v0",
    title: "Retry recovery",
    state: status,
    target: {
      historyIndex: target.historyIndex,
      turn: target.turn,
      chars: target.prompt.length,
      excerpt
    },
    primary: {
      command: "/retry",
      detail: "start a fresh model turn from this target",
      startsModelTurn: true
    },
    preview: {
      command: "/retry --json",
      detail: "show the replay target without starting a model turn",
      startsModelTurn: false
    },
    inspect: ["/history --json", "/last", "/status --json", "/activity --json", "/now --json"],
    editHistory: "/rewind 1 --json",
    automaticReplay: false,
    safety
  };
  return {
    protocol: RETRY_PROTOCOL,
    command: "/retry",
    invokedAs: parsed.invokedAs,
    ok: true,
    status,
    mode: "latest-user-turn",
    replay: {
      historyIndex: target.historyIndex,
      turn: target.turn,
      chars: target.prompt.length,
      excerpt,
      promptIncluded: false
    },
    execution: {
      modelTurn: status === "queued",
      pendingTurnQueued: status === "queued",
      historyMutation: "append-new-attempt"
    },
    safety,
    ...(workflow !== undefined ? { workflow } : {}),
    recovery: {
      afterFailure: true,
      summary: "/retry queues the latest user request as a fresh model turn; --json previews the target only",
      commands: CHAT_FAILURE_RECOVERY_COMMANDS,
      commandOnlyPreview: "/retry --json",
      card: recoveryCard
    },
    next: CHAT_FAILURE_RECOVERY_COMMANDS
  };
}

function formatRetryQueuedHuman(receipt: ChatRetryReceipt): string {
  const card = receipt.recovery.card;
  return [
    "",
    `  ${card.title.toLowerCase()}: queued fresh attempt from turn ${card.target.turn}`,
    `    target  ${card.target.excerpt}`,
    ...(receipt.workflow !== undefined ? [`    workflow ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    run     ${card.primary.command} - ${card.primary.detail}`,
    `    preview ${card.preview.command} - ${card.preview.detail}`,
    `    inspect ${card.inspect.join(" | ")}`,
    `    edit    ${card.editHistory} before retrying if the prompt should change`,
    "    policy  no automatic replay; /retry appends a new attempt and leaves prior transcript intact",
    "    safety  no shell | no network | no workspace writes | no secret reads",
    ""
  ].join("\n");
}

function formatRetryUnavailable(
  parsed: Extract<ParsedRetryArgs, { ok: true }>,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const receipt = {
    protocol: RETRY_PROTOCOL,
    command: "/retry",
    invokedAs: parsed.invokedAs,
    ok: false,
    status: "unavailable",
    reason: "no_user_turn",
    execution: {
      modelTurn: false,
      pendingTurnQueued: false,
      historyMutation: "none"
    },
    ...(workflow !== undefined ? { workflow } : {}),
    next: [
      "Ask a question first",
      "/history --json",
      "/activity --json",
      "/now --json",
      "/help retry"
    ]
  };
  if (parsed.json) {
    return `${JSON.stringify({ retry: receipt })}\n`;
  }
  return [
    "",
    "  Nothing to retry yet. Ask a question first, then run /retry.",
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    ""
  ].join("\n");
}

function formatRetryArgumentError(parsed: Extract<ParsedRetryArgs, { ok: false }>): string {
  const args = parsed.args.join(" ");
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: parsed.input,
    token: parsed.invokedAs,
    reason: parsed.reason,
    ...(args.length > 0 ? { args } : {}),
    detail: "/retry accepts only --json",
    valid: ["/retry", "/retry --json", "/again", "/rerun", "/regenerate"],
    examples: ["/retry", "/retry --json"],
    next: {
      help: "/help retry",
      commandsJson: "/commands retry --json"
    }
  };
  if (parsed.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /retry accepts only --json.",
    args.length > 0 ? `  Extra arguments: ${args}` : "  Extra arguments: none",
    "  Try: /retry",
    "  Search: /help retry",
    ""
  ].join("\n");
}
