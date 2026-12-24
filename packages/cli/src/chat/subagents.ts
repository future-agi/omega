import type { OmegaAgent, ToolDefinition } from "@omega/core"; import { countsAsReadOnlyTool } from "./approval-tool-source.js";

/**
 * The chat agent's focused sub-agents — the allowlist for `/delegate` and `/background`.
 * Unknown targets are denied by callers; read-only agents only receive read-only tools whose claim counts (`countsAsReadOnlyTool`).
 */
export interface ChatSubAgentDescriptor {
  readonly id: string;
  readonly name: string;
  readonly instructions: string;
  /** `read-only` => only readOnly tools from a source whose claim counts; `all` => every chat tool (narrowed by `toolNames` when set). */
  readonly scope: "read-only" | "all";
  /** When set, only the chat tools with these names (a workspace spec's `tools` list). */
  readonly toolNames?: readonly string[];
  /** `workspace` for a `.omega/agents/*.json` spec admitted by workspace-subagents.ts, `ready-made` for {@link READY_MADE_SUBAGENTS}; absent for built-ins. */
  readonly source?: "workspace" | "ready-made";
  /** The workspace-relative spec file of a workspace subagent. */
  readonly path?: string;
  /** A workspace spec's explicit `promptCaching` choice; overlays the chat base spec when set (absent keeps the base's). */
  readonly promptCaching?: boolean;
}

export interface ChatTeamCommandReference {
  readonly protocol: "omega-chat-team-command-reference/v0";
  readonly validAgentIds: readonly string[];
  readonly statusCommands: readonly string[];
  readonly foregroundCommands: readonly string[];
  readonly backgroundCommands: readonly string[];
  readonly safeNextCommands: readonly string[];
}

export const CHAT_SUBAGENTS: readonly ChatSubAgentDescriptor[] = [
  {
    id: "researcher",
    name: "Researcher",
    scope: "read-only",
    instructions:
      "You are a focused investigation sub-agent. Inspect files and search the workspace to answer the " +
      "delegated question. You are STRICTLY READ-ONLY: never modify files or run mutating commands. " +
      "Return a concise, evidence-backed findings summary that cites the file paths you read."
  },
  {
    id: "coder",
    name: "Coder",
    scope: "all",
    instructions:
      "You are a focused implementation sub-agent. Make the smallest change that satisfies the delegated " +
      "task, then run focused verification. Return what you changed and what you verified, concisely."
  }
];

export const CHAT_TEAM_COMMAND_REFERENCE: ChatTeamCommandReference = {
  protocol: "omega-chat-team-command-reference/v0",
  validAgentIds: CHAT_SUBAGENTS.map((agent) => agent.id),
  statusCommands: ["/agents --json", "/society --json"],
  foregroundCommands: ["/delegate <agent> <task> [--json]"],
  backgroundCommands: [
    "/background [agent] [--from <ref>] [--tries 1..3] <task> [--json]",
    "/tasks --json",
    "/task <id> --json",
    "/resume-task <id> --json",
    "/cancel-task <id> --json",
    "/merge-task <id> --json",
    "/continue-task <id> <message> [--json]"
  ],
  safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"]
};

/** The command reference for a roster: the built-ins plus any admitted workspace specs. */
export function chatTeamCommandReferenceFor(subagents: readonly ChatSubAgentDescriptor[]): ChatTeamCommandReference {
  return { ...CHAT_TEAM_COMMAND_REFERENCE, validAgentIds: subagents.map((agent) => agent.id) };
}

/** Build a sub-agent spec by narrowing the chat agent's spec to a focused role + tool scope. */
export function buildChatSubAgent(
  descriptor: ChatSubAgentDescriptor,
  base: OmegaAgent["spec"],
  tools: readonly ToolDefinition[]
): { spec: OmegaAgent["spec"]; tools: ToolDefinition[] } {
  const named = descriptor.toolNames === undefined ? tools : tools.filter((tool) => descriptor.toolNames!.includes(tool.name));
  const scopedTools =
    descriptor.scope === "read-only" ? named.filter((tool) => countsAsReadOnlyTool(tool)) : [...named]; // a read-only claim counts only from its source
  const spec: OmegaAgent["spec"] = {
    ...base,
    id: `chat-sub-${descriptor.id}`,
    name: descriptor.name,
    instructions: descriptor.instructions,
    tools: scopedTools.map((tool) => tool.name),
    ...(descriptor.scope === "read-only" ? { toolConcurrency: 4 } : {}),
    ...(descriptor.promptCaching === undefined ? {} : { promptCaching: descriptor.promptCaching })
  };
  return { spec, tools: scopedTools };
}

/** A governed delegation receipt — visible, reviewable, never a silent spawn. */
export function formatDelegationCard(
  descriptor: ChatSubAgentDescriptor,
  task: string,
  carriedTurns: number,
  model: string,
  resultText: string,
  returnAgentId = "omega-chat"
): string {
  const body = resultText
    .trim()
    .split("\n")
    .map((line) => `  │  ${line}`)
    .join("\n");
  return (
    `\n  ┌─ delegated → ${descriptor.name} (chat-sub-${descriptor.id})\n` +
    `  │  task: ${task}\n` +
    `  │  carried: ${carriedTurns} turn(s) of context · model: ${model} · scope: ${descriptor.scope}\n` +
    `  │\n${body}\n` +
    `  └─ returned to ${returnAgentId}\n\n`
  );
}

/**
 * Roles for everyday jobs, offered next to the built-in researcher and coder by `/delegate`, `/background` and
 * `/agent` (`chatSubagentsFor` adds them). A project's own role with the same id is used instead. They are never part
 * of a team plan or of the agents an orchestration script may start.
 */
export const READY_MADE_SUBAGENTS: readonly ChatSubAgentDescriptor[] = [
  {
    id: "tutor",
    name: "Tutor",
    source: "ready-made",
    scope: "read-only",
    instructions:
      "You are a patient tutor. Explain the topic you are given step by step in plain words, with one small example " +
      "taken from this workspace when it has one. Read files to check what you say; never modify them. " +
      "End with one short exercise or next step."
  },
  {
    id: "writer",
    name: "Writer",
    source: "ready-made",
    scope: "all",
    toolNames: ["file_list", "file_read", "find_files", "grep", "file_write", "edit_file"],
    instructions:
      "You are a writer. Draft or revise the text you are asked for. Read the related files first and keep their tone " +
      "and terms. Change only the files the task names, never invent facts, and return a short summary of what you wrote."
  },
  {
    id: "design-reviewer",
    name: "UI reviewer",
    source: "ready-made",
    scope: "read-only",
    instructions:
      "You review user interfaces. Check the screens, components or texts you are given for clarity, consistency, " +
      "accessibility, and empty, loading and error states. Never modify files. Return findings first, the most " +
      "important one on top, each with the file or screen and a suggested fix."
  },
  {
    id: "data-helper",
    name: "Data helper",
    source: "ready-made",
    scope: "read-only",
    instructions:
      "You help with data. Read the tables, spreadsheets or logs you are given and answer the question with the figures " +
      "and the file and rows they come from. Never modify files or make up a value; say what is missing, and say when " +
      "a figure is an estimate."
  }
];
