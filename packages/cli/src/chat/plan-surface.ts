import type { Message, RunOutput } from "@omega/core";
import {
  ChatPlanParseError,
  chatPlanPrompt,
  executeChatPlan,
  parseChatPlan,
  renderChatPlanCard,
  renderChatPlanReceipt,
  type ChatPlanExecutorIo,
  type ChatPlanStep,
  type ChatPlanStepConfirm,
  type ChatPlanStepDecision
} from "../chat-plan.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { contentToText, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

export interface PlanSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getHistory: () => Message[];
  readonly runModel: (input: string, history: readonly Message[]) => Promise<RunOutput>;
  readonly confirmStep: (request: ChatPlanStepConfirm, json: boolean) => Promise<ChatPlanStepDecision>;
  readonly persistTranscript: (history: Message[]) => Promise<void>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** The running command's stop signal (the TUI's Esc); the executor quits the plan when it fires. */
  readonly getSignal?: () => AbortSignal | undefined;
}

interface ParsedPlanCommand {
  readonly json: boolean;
  readonly goal: string;
}

export function createPlanSlashCommand<Ctx>(
  input: PlanSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/plan",
    summary: "typed, reviewable plan \u2014 /plan <goal>; runs step-by-step with a per-step approval gate",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parsePlanCommand(input, line);
      if (parsed.goal.length === 0) {
        writeOut(input.io, formatPlanMissingArgumentError(line, parsed));
        return;
      }
      await runPlanCommand(input, parsed.goal, parsed.json);
    }
  };
}

export async function runPlanCommand(
  input: PlanSlashCommandInput,
  goal: string,
  planJson: boolean
): Promise<void> {
  const workflow = planWorkflowCockpit(input);
  if (!planJson) {
    writeOut(input.io, `\n  drafting a plan for: ${goal}\u2026\n`);
    if (workflow !== undefined) {
      writeOut(input.io, planWorkflowLine(workflow));
    }
  }

  let planText: string;
  try {
    const planRun = await input.runModel(workflowAwarePlanPrompt(goal, workflow), input.getHistory());
    planText = contentToText(planRun.content);
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 160);
    writeOut(
      input.io,
      planJson
        ? `${JSON.stringify({ plan: "error", goal, error: detail, ...(workflow !== undefined ? { workflow } : {}) })}\n`
        : `\n  \u26a0 could not draft a plan: ${detail}\n${workflow !== undefined ? planWorkflowLine(workflow) : "\n"}`
    );
    return;
  }

  let plan;
  try {
    plan = parseChatPlan(planText, goal);
  } catch (error) {
    if (error instanceof ChatPlanParseError) {
      writeOut(
        input.io,
        planJson
          ? `${JSON.stringify({ plan: "unparseable", goal, error: error.message, ...(workflow !== undefined ? { workflow } : {}) })}\n`
          : `\n  \u26a0 I couldn't turn that into a runnable plan (${error.message}). Nothing was run.\n${workflow !== undefined ? planWorkflowLine(workflow) : "\n"}`
      );
      return;
    }
    throw error;
  }

  if (planJson) {
    writeOut(
      input.io,
      `${JSON.stringify({
        plan: {
          kind: plan.kind,
          goal: plan.goal,
          ...(plan.summary !== undefined ? { summary: plan.summary } : {}),
          steps: plan.steps,
          ...(workflow !== undefined ? { workflow } : {})
        }
      })}\n`
    );
  } else {
    writeOut(input.io, renderChatPlanCard(plan));
  }

  const runPlanStep = async (step: ChatPlanStep): Promise<string> => {
    const stepInput = [
      "Execute ONLY this step of the plan, then stop:",
      `Step ${step.id}: ${step.title}`,
      `Intent: ${step.intent}`,
      ...(step.preview !== undefined ? [`Suggested action: ${step.preview}`] : []),
      "Do exactly this step and report what you did in one line. Do not start later steps."
    ].join("\n");
    const stepRun = await input.runModel(stepInput, input.getHistory());
    const text = contentToText(stepRun.content).trim();
    const history = input.getHistory();
    history.push(
      { role: "user", content: `[plan step ${step.id}] ${step.title}` },
      { role: "assistant", content: text }
    );
    return text.length > 0 ? text.split("\n")[0]!.slice(0, 200) : "done";
  };

  const signal = input.getSignal?.();
  const executorIo: ChatPlanExecutorIo = {
    confirm: (request) => input.confirmStep(request, planJson),
    runStep: runPlanStep,
    ...(planJson ? {} : { writeLine: (text: string) => writeOut(input.io, `${text}\n`) }),
    ...(signal !== undefined ? { signal } : {})
  };
  const execution = await executeChatPlan(plan, executorIo);
  await input.persistTranscript(input.getHistory());
  if (planJson) {
    writeOut(input.io, `${JSON.stringify({
      planExecution: {
        goal: execution.goal,
        aborted: execution.aborted,
        steps: execution.steps,
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`);
  } else {
    writeOut(input.io, renderChatPlanReceipt(execution));
    if (workflow !== undefined) {
      writeOut(input.io, planWorkflowLine(workflow));
    }
  }
}

function parsePlanCommand(input: Pick<PlanSlashCommandInput, "json">, line: string): ParsedPlanCommand {
  const args = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(args);
  return {
    json: input.json || control.json,
    goal: control.bodyArgs.join(" ").trim()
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

function formatPlanMissingArgumentError(line: string, parsed: ParsedPlanCommand): string {
  const input = line.trim();
  const args = input.split(/\s+/).slice(1).join(" ");
  const valid = ["/plan <goal>", "/plan <goal> --json"];
  const examples = ["/plan rename the retry budget across the chat module --json"];
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input,
        token: "/plan",
        reason: "missing-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail: "missing plan goal",
        valid,
        examples,
        next: {
          help: "/help plan",
          commandsJson: "/commands plan --json"
        }
      }
    })}\n`;
  }
  return [
    "",
    "  Command not run: /plan missing plan goal.",
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${valid.join(" | ")}`,
    `  Try: ${examples[0]}`,
    "  Search: /help plan",
    ""
  ].join("\n");
}

function planWorkflowCockpit(input: PlanSlashCommandInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function workflowAwarePlanPrompt(goal: string, workflow: ChatWorkflowCockpitSummary | undefined): string {
  const base = chatPlanPrompt(goal);
  if (workflow === undefined) {
    return base;
  }
  return [
    base,
    "",
    "Current Omega workflow evidence:",
    `- ${formatWorkflowCockpitSummary(workflow)}`,
    "Use this evidence when choosing the plan shape. If it shows a dirty preflight blocker, include the inspection or repair work before claiming readiness."
  ].join("\n");
}

function planWorkflowLine(workflow: ChatWorkflowCockpitSummary): string {
  return `  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
}
