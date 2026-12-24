import type { Message } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitRouteSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const LAST_RESPONSE_PROTOCOL = "omega-chat-last-response/v0";
const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

export interface LastResponseSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getText: () => string;
  readonly getHistory: () => readonly Message[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createLastResponseSlashCommand<Ctx>(
  input: LastResponseSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/last",
    aliases: ["/last-reply", "/response", "/answer"],
    summary: "show the latest assistant response",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/last", "/last-reply", "/response", "/answer"].includes(slashToken(line)),
    run: (line) => {
      const parsed = parseLastResponseArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatLastResponseArgumentError(parsed));
        return;
      }
      const latest = latestAssistantResponse(input.getHistory(), input.getText());
      const workflow = input.getLastWorkflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
        : undefined;
      writeOut(input.io, formatLastResponseReceipt(parsed, latest, workflow));
    }
  };
}

type ParsedLastResponseArgs =
  | { readonly ok: true; readonly input: string; readonly invokedAs: string; readonly args: readonly string[]; readonly json: boolean }
  | { readonly ok: false; readonly input: string; readonly invokedAs: string; readonly args: readonly string[]; readonly json: boolean };

function parseLastResponseArgs(line: string, globalJson: boolean): ParsedLastResponseArgs {
  const input = line.trim();
  const invokedAs = slashToken(input) || "/last";
  const args = input.split(/\s+/).slice(1);
  let start = 0;
  let end = args.length;
  let json = globalJson;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  const values = args.slice(start, end);
  if (values.length > 0) {
    return { ok: false, input, invokedAs, args, json };
  }
  return { ok: true, input, invokedAs, args, json };
}

interface LatestAssistantResponse {
  readonly text: string;
  readonly historyIndex?: number;
  readonly turn?: number;
}

function latestAssistantResponse(history: readonly Message[], fallbackText: string): LatestAssistantResponse {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message?.role !== "assistant") {
      continue;
    }
    const text = messageContentToText(message.content);
    if (text.trim().length === 0) {
      continue;
    }
    return {
      text,
      historyIndex: index + 1,
      turn: history.slice(0, index + 1).filter((entry) => entry.role === "user").length
    };
  }
  return { text: fallbackText };
}

function messageContentToText(content: Message["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

function formatLastResponseReceipt(
  parsed: Extract<ParsedLastResponseArgs, { ok: true }>,
  latest: LatestAssistantResponse,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const hasText = latest.text.trim().length > 0;
  const receipt = {
    protocol: LAST_RESPONSE_PROTOCOL,
    command: "/last",
    invokedAs: parsed.invokedAs,
    ok: hasText,
    status: hasText ? "available" : "empty",
    source: "latest-assistant-message",
    ...(hasText
      ? {
          assistant: {
            ...(latest.historyIndex !== undefined ? { historyIndex: latest.historyIndex } : {}),
            ...(latest.turn !== undefined ? { turn: latest.turn } : {}),
            chars: latest.text.length,
            contentIncluded: true,
            content: latest.text
          }
        }
      : { reason: "no_assistant_reply" }),
    execution: {
      modelTurn: false,
      pendingTurnQueued: false
    },
    safety: {
      runsShell: false,
      liveNetwork: false,
      writesWorkspace: false,
      readsWorkspace: false,
      readsSecrets: false
    },
    ...(workflow !== undefined ? { workflow } : {}),
    next: [
      "/copy --json",
      "/save <path> --json",
      "/history --json",
      "/retry"
    ]
  };
  if (parsed.json) {
    return `${JSON.stringify({ lastResponse: receipt })}\n`;
  }
  if (!hasText) {
    return [
      "",
      "  No assistant response yet. Ask a question first, then run /last.",
      ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitRouteSummary(workflow)}`] : []),
      ""
    ].join("\n");
  }
  const turn = latest.turn !== undefined ? `turn ${latest.turn}` : "latest";
  return [
    "",
    `  last assistant response (${turn}, ${latest.text.length} chars):`,
    ...(workflow !== undefined ? [`  workflow ${formatWorkflowCockpitRouteSummary(workflow)}`] : []),
    "",
    latest.text,
    "",
    "  Next: /copy --json | /save <path> --json | /retry",
    ""
  ].join("\n");
}

function formatLastResponseArgumentError(parsed: Extract<ParsedLastResponseArgs, { ok: false }>): string {
  const args = parsed.args.join(" ");
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: parsed.input,
    token: parsed.invokedAs,
    reason: "invalid-arguments",
    ...(args.length > 0 ? { args } : {}),
    detail: "/last accepts only --json",
    valid: ["/last", "/last --json", "/last-reply", "/response", "/answer"],
    examples: ["/last", "/last --json"],
    next: {
      help: "/help last",
      commandsJson: "/commands last --json"
    }
  };
  if (parsed.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /last accepts only --json.",
    args.length > 0 ? `  Extra arguments: ${args}` : "  Extra arguments: none",
    "  Try: /last",
    "  Search: /help last",
    ""
  ].join("\n");
}
