import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { formatControlReceipt, type ChatOperatorState } from "./operator-state.js";
import { AGENT_CONTROL_PROTOCOL, formatAgentControlStatus } from "./status-formatters.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface AgentControlSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly mainAgentId: string;
  readonly currentAgentId: string;
  /** Read on each /agent run, so a /model switch shows up. */
  readonly getModel: () => string;
  readonly state: ChatOperatorState;
  readonly subagents: readonly ChatSubAgentDescriptor[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

interface ParsedAgentArgs {
  readonly token: string;
  readonly args: readonly string[];
  readonly values: readonly string[];
  readonly target: string;
  readonly json: boolean;
}

export function createAgentControlSlashCommand<Ctx>(
  input: AgentControlSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/agent",
    summary: "show or choose preferred agent lane \u2014 /agent [main|researcher|coder]",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => runAgentCommand(input, line)
  };
}

function runAgentCommand(input: AgentControlSlashCommandInput, line: string): void {
  const parsed = parseAgentArgs(input, line);
  if (parsed.values.length === 0) {
    writeOut(input.io, formatAgentControlStatus({
      json: parsed.json,
      mainAgentId: input.mainAgentId,
      model: input.getModel(),
      activeAgent: input.state.activeAgent,
      subagents: input.subagents,
      ...agentWorkflowCockpit(input)
    }));
    return;
  }

  if (parsed.values.length > 1) {
    writeOut(input.io, formatAgentArgumentError(input, line, parsed, "expected one lane or id"));
    return;
  }

  if (parsed.target === "main" || parsed.target === input.mainAgentId || parsed.target === input.currentAgentId) {
    input.state.activeAgent = undefined;
    writeOut(input.io, formatAgentControlReceipt({ activeAgent: "main" }, parsed.json, agentWorkflowCockpit(input).workflow));
    return;
  }

  const descriptor = input.subagents.find((subagent) => subagent.id === parsed.target);
  if (descriptor === undefined) {
    writeOut(input.io, formatAgentArgumentError(input, line, parsed, `unknown lane/id '${parsed.target}'`));
    return;
  }

  input.state.activeAgent = descriptor.id;
  writeOut(
    input.io,
    formatAgentControlReceipt({ activeAgent: descriptor.id, scope: descriptor.scope }, parsed.json, agentWorkflowCockpit(input).workflow)
  );
}

function agentWorkflowCockpit(input: Pick<AgentControlSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function formatAgentControlReceipt(
  payload: Record<string, unknown>,
  json: boolean,
  workflow: ChatWorkflowCockpitSummary | undefined
): string {
  if (json) {
    return `${JSON.stringify({ agent: { protocol: AGENT_CONTROL_PROTOCOL, ...payload, ...(workflow !== undefined ? { workflow } : {}) } })}\n`;
  }
  if (workflow === undefined) {
    return formatControlReceipt("agent", payload, json);
  }
  const receipt = { ...payload, workflow };
  const detail = Object.entries(payload)
    .map(([key, value]) => `${key}=${formatAgentControlValue(value)}`)
    .join(" · ");
  return `\n  agent: ${detail}\n  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
}

function formatAgentControlValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return "none";
  }
  return JSON.stringify(value);
}

function parseAgentArgs(input: AgentControlSlashCommandInput, line: string): ParsedAgentArgs {
  const token = slashToken(line);
  const args = token.length > 0 ? line.trim().slice(token.length).trim().split(/\s+/).filter(Boolean) : [];
  const values = args.filter((arg) => arg !== "--json");
  const json = input.json || args.includes("--json");
  return {
    token,
    args,
    values,
    json,
    target: values[0] ?? ""
  };
}

function formatAgentArgumentError(
  input: AgentControlSlashCommandInput,
  line: string,
  parsed: ParsedAgentArgs,
  detail: string
): string {
  const token = parsed.token || slashToken(line);
  const commandInput = line.trim();
  const args = parsed.args.join(" ");
  const helpToken = token.slice(1);
  const valid = validAgentArguments(input);
  const examples = agentArgumentExamples(input);
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: commandInput,
        token,
        reason: "invalid-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail,
        valid,
        examples,
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} ${detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${valid.join(" | ")}`,
    `  Try: ${examples.join(" | ")}`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

function validAgentArguments(input: AgentControlSlashCommandInput): readonly string[] {
  return dedupe([
    "main",
    input.mainAgentId,
    input.currentAgentId,
    ...input.subagents.map((subagent) => subagent.id),
    "--json"
  ]);
}

function agentArgumentExamples(input: AgentControlSlashCommandInput): readonly string[] {
  const examples = ["/agent", "/agent --json", "/agent main"];
  const firstSubagent = input.subagents[0];
  if (firstSubagent !== undefined) {
    examples.push(`/agent ${firstSubagent.id} --json`);
  }
  return examples;
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}
