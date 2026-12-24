import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatEditDelta, ChatCommandIo } from "./types.js";
import {
  computeLineDiff,
  renderReadOnlyEditDiffCard
} from "./edit-diff.js";
import { offeredChatCommands } from "./command-retirement.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { chatStyle, sectionRule } from "./theme.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const DIFF_PROTOCOL = "omega-chat-diff/v0";
const DIFF_REVIEW_PROTOCOL = "omega-chat-diff-review/v0";

export interface DiffSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getDeltas: () => readonly ChatEditDelta[];
  readonly getColor: () => boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatDiffReviewGuidance {
  readonly protocol: typeof DIFF_REVIEW_PROTOCOL;
  readonly status: "no-edits" | "reviewable";
  readonly writeGate: "file writes are apply/reject reviewed before landing";
  readonly inspectCommand: "/diff --json";
  readonly recoverCommands: readonly ["/undo --json", "/redo --json"];
  readonly verifyCommands: readonly ["/test [command]", "/release checklist --json"];
  readonly handoffCommands: readonly string[];
  readonly safety: {
    readonly modelTurn: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly readsFiles: false;
  };
}

export function createDiffSlashCommand<Ctx>(input: DiffSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/diff",
    summary: "show recent agent edits from this session",
    source: "builtin",
    match: (line) => slashToken(line) === "/diff",
    run: (line) => {
      const parsed = parseJsonOnlyDiffArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatDiffArgumentError(line, parsed.args, parsed.json));
        return;
      }
      writeOut(input.io, formatRecentEditDiffs(input.getDeltas(), parsed.json, input.getColor(), diffWorkflow(input)));
    }
  };
}

export function formatRecentEditDiffs(
  deltas: readonly ChatEditDelta[],
  json: boolean,
  color: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const recent = deltas.slice(-5);
  const rows = recent.map((delta) => {
    const diff = computeLineDiff(delta.before ?? "", delta.after ?? "");
    return {
      path: delta.path,
      isNew: delta.before === null,
      removed: diff.removed,
      added: diff.added
    };
  });
  if (json) {
    return `${JSON.stringify({
      protocol: DIFF_PROTOCOL,
      generatedAt: new Date().toISOString(),
      count: rows.length,
      max: 5,
      diff: rows,
      review: buildDiffReviewGuidance(rows.length),
      ...(workflow !== undefined ? { workflow } : {}),
      modelTurn: false,
      next: {
        undo: "/undo --json",
        redo: "/redo --json",
        context: "/context --json",
        test: "/test [command]",
        release: "/release checklist --json",
        handoff: "/handoff --json"
      }
    })}\n`;
  }
  const s = chatStyle(color);
  if (recent.length === 0) {
    return [
      "",
      `  ${sectionRule("recent agent edits · 0", 60, s)}`,
      `  ${s.muted("No agent edits in this session yet.")}`,
      ...(workflow !== undefined ? [`  ${s.muted(`Workflow: ${formatWorkflowCockpitSummary(workflow)}`)}`] : []),
      `  ${s.muted("Next: /workflow context-diff --json -> /code <task> -> /diff --json")}`,
      ""
    ].join("\n");
  }
  const rendered = recent
    .map((delta) => renderReadOnlyEditDiffCard(delta.path, computeLineDiff(delta.before ?? "", delta.after ?? ""), delta.before === null, color))
    .join("");
  return [
    "",
    `  ${sectionRule(`recent agent edits · ${recent.length}`, 60, s)}${rendered}`,
    "",
    `  ${s.muted("review loop:")}`,
    ...(workflow !== undefined ? [`    ${s.muted("workflow")} ${formatWorkflowCockpitSummary(workflow)}`] : []),
    `    ${s.muted("writes were apply/reject gated before landing")}`,
    `    ${s.muted("recover")}  /undo --json -> /redo --json`,
    // OT-FIX-TUI-1-c: `/release checklist` is a maintainer command; without OMEGA_MAINTAINER=1 the loop names /test only.
    `    ${s.muted("verify")}   ${offeredChatCommands(["/test [command]", "/release checklist --json"]).join(" -> ")}`,
    `    ${s.muted("handoff")}  ${CHAT_MANUAL_HANDOFF_COMMANDS.join(" -> ")}`,
    ""
  ].join("\n");
}

function buildDiffReviewGuidance(count: number): ChatDiffReviewGuidance {
  return {
    protocol: DIFF_REVIEW_PROTOCOL,
    status: count === 0 ? "no-edits" : "reviewable",
    writeGate: "file writes are apply/reject reviewed before landing",
    inspectCommand: "/diff --json",
    recoverCommands: ["/undo --json", "/redo --json"],
    verifyCommands: ["/test [command]", "/release checklist --json"],
    handoffCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
    safety: {
      modelTurn: false,
      runsShell: false,
      writes: false,
      readsFiles: false
    }
  };
}

function diffWorkflow(input: DiffSlashCommandInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function parseJsonOnlyDiffArgs(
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

function formatDiffArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/diff",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/diff --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /diff only accepts --json.",
    `  Extra arguments: ${args}`,
    "  Try: /diff --json",
    "  Search: /help diff",
    ""
  ].join("\n");
}
