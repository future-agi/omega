import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  formatChatResetOutcomeLines,
  chatResetOutcomeJson,
  type NewChatResetTarget
} from "./new-chat-reset-copy.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const NEW_CHAT_PROTOCOL = "omega-chat-new/v0";

export interface NewChatSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /** Returns where the reset landed (OMEGA-QA-044) so the receipt can describe the real outcome. */
  readonly resetChat: () => Promise<NewChatResetTarget | void>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createNewChatSlashCommand<Ctx>(input: NewChatSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/new",
    aliases: ["/reset"],
    summary: "start a fresh in-session conversation (memory stays)",
    source: "builtin",
    match: (line) => ["/new", "/reset"].includes(slashToken(line)),
    run: async (line) => {
      const parsed = parseJsonOnlyNewChatArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatNewChatArgumentError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow = workflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(workflowReceipt)
        : undefined;
      const reset = (await input.resetChat()) ?? undefined;
      writeOut(input.io, formatNewChatReceipt(parsed.json, workflow, reset));
    }
  };
}

function formatNewChatReceipt(
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary,
  reset?: NewChatResetTarget
): string {
  if (json) {
    return `${JSON.stringify({
      new: {
        protocol: NEW_CHAT_PROTOCOL,
        historyCleared: true,
        memoryPreserved: true,
        transcriptReset: true,
        modelTurn: false,
        ...chatResetOutcomeJson(reset),
        ...(workflow !== undefined ? { workflow, workflowCleared: true } : {})
      }
    })}\n`;
  }
  return [
    "",
    ...formatChatResetOutcomeLines("New chat context started.", reset),
    ...(workflow !== undefined
      ? [
        `  Prior workflow: ${formatWorkflowCockpitSummary(workflow)}`,
        "  Workflow receipt cleared for new chat context."
      ]
      : []),
    ""
  ].join("\n");
}

function parseJsonOnlyNewChatArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/new",
    args: args.join(" ")
  };
}

function formatNewChatArgumentError(line: string, token: string, args: string, json: boolean): string {
  const helpToken = token.slice(1);
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/new --json", "/reset --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json.`,
    `  Extra arguments: ${args}`,
    `  Try: ${token} --json`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}
