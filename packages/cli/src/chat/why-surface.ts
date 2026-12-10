import type { InMemoryTraceSink, RunOutput } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  handleWhyCommand,
  whyCommand,
  type WhyCommandHealthRef
} from "../chat-why-command.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

export interface WhySlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getLastRunOutput: () => RunOutput | undefined;
  readonly getLastTraceSink: () => InMemoryTraceSink | undefined;
  readonly buildHealthRef: () => Promise<WhyCommandHealthRef>;
  readonly now: () => Date;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createWhySlashCommand<Ctx>(
  input: WhySlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/why",
    aliases: ["/blame"],
    summary: whyCommand.summary,
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseWhyArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatWhyArgumentError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      await handleWhyCommand({
        lastRunOutput: input.getLastRunOutput(),
        traceSink: input.getLastTraceSink(),
        write: (text: string) => writeOut(input.io, text),
        json: parsed.json,
        health: await input.buildHealthRef(),
        attributedAt: input.now().toISOString(),
        ...(workflowReceipt !== undefined ? { workflow: buildWorkflowCockpitSummary(workflowReceipt) } : {})
      });
    }
  };
}

function parseWhyArgs(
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
    token: slashToken(line) || "/why",
    args: args.join(" ")
  };
}

function formatWhyArgumentError(line: string, token: string, args: string, json: boolean): string {
  const helpToken = token.slice(1);
  const error = {
    protocol: COMMAND_ERROR_PROTOCOL,
    input: line.trim(),
    token,
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: [`${token} --json`]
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
