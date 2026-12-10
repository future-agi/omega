import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatFeedbackItem, ChatOperatorState } from "./operator-state.js";
import type { ChatCommandIo } from "./types.js";
import { truncateText, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const BUG_PROTOCOL = "omega-chat-bug/v0";

export interface ChatBugReceipt {
  readonly protocol: typeof BUG_PROTOCOL;
  readonly generatedAt: string;
  readonly status: "recorded" | "needs-summary";
  readonly report: {
    readonly id?: string;
    readonly summary?: string;
    readonly feedbackId?: string;
  };
  readonly session: {
    readonly id: string;
    readonly project: string;
    readonly workspace: string;
  };
  readonly runtime: {
    readonly model: string;
    readonly provider: string;
    readonly turns: number;
    readonly historyMessages: number;
  };
  readonly boundary: {
    readonly sentExternally: false;
    readonly modelTurn: false;
    readonly readsSecrets: false;
  };
  readonly commands: {
    readonly inspect: readonly string[];
    readonly issueTracker: string;
  };
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly next: readonly string[];
}

export interface BugSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly getProviderId: () => string;
  readonly operator: ChatOperatorState;
  readonly getModel: () => string;
  readonly getTurns: () => number;
  readonly getHistoryMessages: () => number;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createBugSlashCommand<Ctx>(input: BugSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/bug",
    aliases: ["/report-bug"],
    summary: "record a local bug report receipt - /bug <summary>",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseBugArgs(line);
      const receipt = buildBugReceipt(input, parsed.summary);
      writeOut(input.io, formatBugReceipt(receipt, input.json || parsed.json));
    }
  };
}

export function buildBugReceipt(input: BugSlashCommandInput, summary: string): ChatBugReceipt {
  const trimmed = summary.trim();
  const item = trimmed.length > 0 ? recordBugFeedback(input.operator, trimmed) : undefined;
  return {
    protocol: BUG_PROTOCOL,
    generatedAt: new Date().toISOString(),
    status: item !== undefined ? "recorded" : "needs-summary",
    report: item !== undefined
      ? {
        id: `bug-${item.id}`,
        summary: item.text.replace(/^bug:\s*/i, ""),
        feedbackId: item.id
      }
      : {},
    session: {
      id: input.sessionId,
      project: input.projectId,
      workspace: input.workspaceRoot
    },
    runtime: {
      model: input.getModel(),
      provider: input.getProviderId(),
      turns: input.getTurns(),
      historyMessages: input.getHistoryMessages()
    },
    boundary: {
      sentExternally: false,
      modelTurn: false,
      readsSecrets: false
    },
    commands: {
      inspect: ["/bug --json", "/feedback", "/handoff --json", "/doctor --json"],
      issueTracker: "copy this receipt into your issue tracker"
    },
    ...bugWorkflowCockpit(input),
    next: item !== undefined
      ? ["/bug --json", "/handoff --json", "/doctor --json"]
      : ["/bug <what happened>", "/doctor", "/handoff"]
  };
}

export function formatBugReceipt(receipt: ChatBugReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ bug: receipt })}\n`;
  }
  const summary = receipt.report.summary ?? "missing";
  return [
    "",
    "  bug report:",
    `    status       : ${receipt.status}`,
    `    id           : ${receipt.report.id ?? "not-recorded"}`,
    `    summary      : ${summary}`,
    `    session      : ${receipt.session.id} | project=${receipt.session.project}`,
    `    runtime      : ${receipt.runtime.model} / ${receipt.runtime.provider} | turns=${receipt.runtime.turns} | history=${receipt.runtime.historyMessages}`,
    "    boundary     : local only | no external send | no secret reads | no model turn",
    `    inspect      : ${receipt.commands.inspect.join(" | ")}`,
    `    issue        : ${receipt.commands.issueTracker}`,
    ...(receipt.workflow !== undefined ? [`    workflow     : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    next         : ${receipt.next.join(" | ")}`,
    ""
  ].join("\n");
}

function bugWorkflowCockpit(input: Pick<BugSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function recordBugFeedback(operator: ChatOperatorState, summary: string): ChatFeedbackItem {
  const item: ChatFeedbackItem = {
    id: `fb-${operator.feedbackItems.length + 1}`,
    text: `bug: ${truncateText(summary, 480)}`,
    createdAt: new Date().toISOString()
  };
  operator.feedbackItems.push(item);
  return item;
}

function parseBugArgs(line: string): { readonly summary: string; readonly json: boolean } {
  const args = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(args);
  return {
    summary: control.bodyArgs.join(" ").trim(),
    json: control.json
  };
}

function parseJsonControlArgs(args: readonly string[]): { readonly json: boolean; readonly bodyArgs: readonly string[] } {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}
