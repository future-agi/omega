export type ChatCommandCategory =
  | "core"
  | "setup"
  | "context"
  | "workflow"
  | "capabilities"
  | "team"
  | "memory"
  | "session"
  | "operator"
  | "extension";

export const CHAT_COMMAND_CATEGORY_ORDER: readonly ChatCommandCategory[] = [
  "core",
  "setup",
  "context",
  "workflow",
  "capabilities",
  "team",
  "memory",
  "session",
  "operator",
  "extension"
];

export const CHAT_COMMAND_CATEGORY_LABELS: Record<ChatCommandCategory, string> = {
  core: "Core",
  setup: "Setup and Safety",
  context: "Context and Files",
  workflow: "Workflow and Code",
  capabilities: "Capabilities and MCP",
  team: "Agents and Background",
  memory: "Memory and Attribution",
  session: "Sessions",
  operator: "Operator Controls",
  extension: "Extensions"
};

export type ChatCommandTurnEffect = "command-only" | "model-turn" | "model-workflow";

export const CHAT_COMMAND_TURN_EFFECT_ORDER: readonly ChatCommandTurnEffect[] = [
  "command-only",
  "model-turn",
  "model-workflow"
];

// Display copy in plain words — what actually happens when the command runs, not taxonomy jargon.
// The machine ids (the ChatCommandTurnEffect keys, JSON `id`/`turnEffect` fields) are stable API and
// never change; every surface should render THESE strings so none needs its own mapping layer.
export const CHAT_COMMAND_TURN_EFFECT_LABELS: Record<ChatCommandTurnEffect, string> = {
  "command-only": "instant — nothing sent to the AI",
  "model-turn": "asks the AI",
  "model-workflow": "runs an AI workflow"
};

export const CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS: Record<ChatCommandTurnEffect, string> = {
  "command-only": "No model turn",
  "model-turn": "Starts a model turn",
  "model-workflow": "Starts a model-backed workflow"
};
