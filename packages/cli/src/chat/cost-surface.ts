import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const COST_PROTOCOL = "omega-chat-cost/v0";

export interface ChatCostSnapshot {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
  readonly priced: boolean;
  /** Turns that reported usage but had no USD figure (`chat/turn-cost.ts` `addChatTurnCost`). */
  readonly unpricedTurns?: number;
  /** Why they had none, each reason once (`billed by your plan, not per token`, ...). */
  readonly unpricedReasons?: readonly string[];
}

export interface CostSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getCost: () => ChatCostSnapshot;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createCostSlashCommand<Ctx>(input: CostSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/cost",
    summary: "session token + USD total",
    source: "builtin",
    match: (line) => slashToken(line) === "/cost",
    run: (line) => {
      const parsed = parseJsonOnlyCostArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatCostArgumentError(line, parsed.args, parsed.json));
        return;
      }
      writeOut(input.io, formatCostStatus(input.getCost(), parsed.json, costWorkflowCockpit(input)));
    }
  };
}

/**
 * The `/cost` record (`--json`) or line. `usd` is the priced turns' dollars (four decimal places in the record);
 * `unpricedTurns` counts the turns that had no USD figure and `reason` says why (each reason once, joined by `; `),
 * both present only when there was such a turn. The line gives the dollars to four decimal places below $1 and to
 * cents from $1, then `(N turns unpriced)` when some turns had no figure; with no priced turn, the reason instead.
 */
export function formatCostStatus(cost: ChatCostSnapshot, json: boolean, workflow?: ChatWorkflowCockpitSummary): string {
  const unpricedTurns = cost.unpricedTurns ?? 0;
  const reason = unpricedTurns > 0 && (cost.unpricedReasons?.length ?? 0) > 0 ? cost.unpricedReasons!.join("; ") : undefined;
  if (json) {
    return `${JSON.stringify({
      cost: {
        protocol: COST_PROTOCOL,
        inputTokens: cost.inputTokens,
        outputTokens: cost.outputTokens,
        priced: cost.priced,
        ...(cost.priced ? { usd: Number(cost.usd.toFixed(4)) } : {}),
        ...(unpricedTurns > 0 ? { unpricedTurns } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(workflow !== undefined ? { workflow } : {}),
        modelTurn: false
      }
    })}\n`;
  }
  const dollars = cost.priced
    ? ` \u00b7 ${approximateChatCostUsd(cost.usd)}${unpricedTurns > 0 ? ` (${unpricedTurns} ${unpricedTurns === 1 ? "turn" : "turns"} unpriced)` : ""}`
    : ` \u00b7 (${reason ?? "price unknown for this model"})`;
  return "\n" +
    `  session: ${cost.inputTokens} tok in \u00b7 ${cost.outputTokens} out${dollars}` +
    `${workflow !== undefined ? `\n  workflow: ${formatWorkflowCockpitSummary(workflow)}` : ""}\n`;
}

/** Dollars as the `/cost` line prints them: `~$0.0139` below $1, `<$0.0001` below $0.00005 (not zero), `~$1.27` from $1. */
export function approximateChatCostUsd(usd: number): string {
  if (usd >= 1) return `~$${usd.toFixed(2)}`;
  if (usd > 0 && usd < 0.00005) return "<$0.0001";
  return `~$${usd.toFixed(4)}`;
}

function costWorkflowCockpit(input: Pick<CostSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function parseJsonOnlyCostArgs(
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

function formatCostArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/cost",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/cost --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /cost only accepts --json.",
    `  Extra arguments: ${args}`,
    "  Try: /cost --json",
    "  Search: /help cost",
    ""
  ].join("\n");
}
