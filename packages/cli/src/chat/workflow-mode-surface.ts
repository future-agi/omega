import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
const WORKFLOW_MODE_PREVIEW_PROTOCOL = "omega-chat-workflow-mode-preview/v0";

export interface WorkflowModeSlashContext {
  pendingTurnInput: string | undefined;
}

export interface WorkflowModeSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

type WorkflowMode = "ask" | "code" | "architect";

export function createWorkflowModeSlashCommands<Ctx extends WorkflowModeSlashContext>(
  input: WorkflowModeSlashCommandInput
): readonly ChatSlashCommand<Ctx>[] {
  return [
    workflowModeCommand(input, {
      name: "/ask",
      mode: "ask",
      summary: "ask/read-only mode prompt \u2014 /ask <question>",
      missingKey: "ask",
      missingReason: "missing_question",
      humanUsage: "/ask <question> \u2014 answer read-only; do not modify files."
    }),
    workflowModeCommand(input, {
      name: "/code",
      mode: "code",
      summary: "implementation mode prompt \u2014 /code <task>",
      missingKey: "code",
      missingReason: "missing_task",
      humanUsage: "/code <task> \u2014 implement a scoped change and verify it."
    }),
    workflowModeCommand(input, {
      name: "/architect",
      mode: "architect",
      summary: "architecture/planning prompt \u2014 /architect <problem>",
      missingKey: "architect",
      missingReason: "missing_problem",
      humanUsage: "/architect <problem> \u2014 produce architecture/options; no file modifications."
    })
  ];
}

function workflowModeCommand<Ctx extends WorkflowModeSlashContext>(
  input: WorkflowModeSlashCommandInput,
  command: {
    readonly name: "/ask" | "/code" | "/architect";
    readonly mode: WorkflowMode;
    readonly summary: string;
    readonly missingKey: "ask" | "code" | "architect";
    readonly missingReason: string;
    readonly humanUsage: string;
  }
): ChatSlashCommand<Ctx> {
  return {
    name: command.name,
    summary: command.summary,
    acceptsArgs: true,
    source: "builtin",
    run: (line, ctx) => {
      const parsed = parseWorkflowModeArgs(line, command.name, input.json);
      const body = parsed.body;
      if (body.length === 0) {
        writeOut(input.io, formatWorkflowMissing(command, parsed, workflowModeCockpit(input)));
        return;
      }
      const workflowCockpit = workflowModeCockpit(input);
      const prompt = buildWorkflowModePrompt(command.mode, body, workflowCockpit);
      if (!parsed.preview) ctx.pendingTurnInput = prompt;
      if (parsed.json) {
        writeOut(input.io, formatWorkflowModePreview(command, parsed, body, prompt, workflowCockpit));
      }
    }
  };
}

interface ParsedWorkflowModeArgs {
  readonly json: boolean;
  readonly preview: boolean;
  readonly input: string;
  readonly args: string;
  readonly body: string;
}

function parseWorkflowModeArgs(line: string, token: string, globalJson: boolean): ParsedWorkflowModeArgs {
  const input = line.trim();
  const args = input.slice(token.length).trim().split(/\s+/).filter(Boolean);
  const control = parseJsonControlArgs(args);
  return {
    json: globalJson || control.json,
    preview: control.json,
    input,
    args: args.join(" "),
    body: control.bodyArgs.join(" ")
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

function formatWorkflowMissing(
  command: {
    readonly name: "/ask" | "/code" | "/architect";
    readonly missingKey: "ask" | "code" | "architect";
    readonly missingReason: string;
    readonly humanUsage: string;
  },
  parsed: ParsedWorkflowModeArgs,
  workflowCockpit?: ChatWorkflowCockpitSummary
): string {
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input: parsed.input,
        token: command.name,
        reason: "missing-arguments",
        ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
        detail: command.missingReason,
        valid: [`${command.name} <${command.missingKey === "ask" ? "question" : command.missingKey === "code" ? "task" : "problem"}>`, "--json"],
        examples: [`${command.name} ${workflowModeExample(command.missingKey)}`],
        next: {
          help: `/help ${command.name.slice(1)}`,
          commandsJson: `/commands ${command.name.slice(1)} --json`
        },
        ...(workflowCockpit !== undefined ? { workflowCockpit } : {})
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${command.name} ${command.missingReason.replaceAll("_", " ")}.`,
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    ...(workflowCockpit !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflowCockpit)}`] : []),
    `  Valid: ${command.humanUsage}`,
    `  Search: /help ${command.name.slice(1)}`,
    ""
  ].join("\n");
}

function formatWorkflowModePreview(
  command: {
    readonly name: "/ask" | "/code" | "/architect";
    readonly mode: WorkflowMode;
  },
  parsed: ParsedWorkflowModeArgs,
  body: string,
  prompt: string,
  workflowCockpit?: ChatWorkflowCockpitSummary
): string {
  return `${JSON.stringify({
    workflowModePreview: {
      protocol: WORKFLOW_MODE_PREVIEW_PROTOCOL,
      command: command.name,
      mode: command.mode,
      invokedAs: parsed.input,
      input: body,
      prompt: {
        included: false,
        chars: prompt.length,
        sourceBuilder: workflowCockpit !== undefined ? "buildWorkflowModePrompt" : "buildModePrompt"
      },
      execution: {
        status: parsed.preview ? "preview" : "queued",
        modelTurn: !parsed.preview,
        pendingTurnQueued: !parsed.preview
      },
      safety: {
        noShell: parsed.preview,
        noWrites: parsed.preview,
        noLiveNetwork: parsed.preview,
        noSecretReads: parsed.preview
      },
      ...(workflowCockpit !== undefined ? { workflowCockpit } : {}),
      next: {
        queueTurn: `${command.name} ${body}`,
        help: `/help ${command.name.slice(1)}`,
        commandsJson: `/commands ${command.name.slice(1)} --json`
      }
    }
  })}\n`;
}

function workflowModeExample(key: "ask" | "code" | "architect"): string {
  if (key === "ask") return "explain the failing parser";
  if (key === "code") return "fix the failing parser";
  return "design the parser refactor";
}

function workflowModeCockpit(input: Pick<WorkflowModeSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function buildWorkflowModePrompt(mode: WorkflowMode, body: string, workflowCockpit?: ChatWorkflowCockpitSummary): string {
  const prompt = buildModePrompt(mode, body);
  if (workflowCockpit === undefined) {
    return prompt;
  }
  return [
    prompt,
    "",
    "Latest Omega workflow cockpit evidence:",
    `- ${formatWorkflowCockpitSummary(workflowCockpit)}`,
    "- Inspect the latest route receipt before claiming full organism, society, or task-distribution readiness."
  ].join("\n");
}

export function buildModePrompt(mode: WorkflowMode, body: string): string {
  if (mode === "ask") {
    return [
      "Answer this in read-only ask mode.",
      "You may inspect files/search context if needed, but do not modify files and do not run mutating commands.",
      "",
      body
    ].join("\n");
  }
  if (mode === "architect") {
    return [
      "Work in architect mode.",
      "Produce architecture, options, tradeoffs, and an implementation plan. Do not modify files.",
      "",
      body
    ].join("\n");
  }
  return [
    "Work in code mode.",
    "Implement the smallest correct change, use governed tools as needed, and run focused verification.",
    "Report changed files and verification results.",
    "",
    body
  ].join("\n");
}
