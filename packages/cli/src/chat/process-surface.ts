import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { formatProcessStatus, type ChatStatusBackgroundTask } from "./status-formatters.js";
import type { ChatCommandIo } from "./types.js";
import { writePlainOut as writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface ProcessSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getTurn: () => number;
  readonly getBackgroundTasks: () => readonly ChatStatusBackgroundTask[];
  readonly waitForRunningBackgroundTasks: (timeoutMs: number) => Promise<void>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createProcessSlashCommand<Ctx>(input: ProcessSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/ps",
    summary: "process view of active chat/background work",
    source: "builtin",
    match: (line) => slashToken(line) === "/ps",
    run: async (line) => {
      const parsed = parseJsonOnlyProcessArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatProcessArgumentError(line, parsed.args, parsed.json));
        return;
      }
      await input.waitForRunningBackgroundTasks(100);
      writeOut(input.io, formatProcessStatus({
        json: parsed.json,
        turn: input.getTurn(),
        backgroundTasks: input.getBackgroundTasks(),
        ...processWorkflowCockpit(input)
      }));
    }
  };
}

function processWorkflowCockpit(input: Pick<ProcessSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function parseJsonOnlyProcessArgs(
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

function formatProcessArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/ps",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/ps --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /ps only accepts --json.",
    `  Extra arguments: ${args}`,
    "  Try: /ps --json",
    "  Search: /help ps",
    ""
  ].join("\n");
}
