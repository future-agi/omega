/**
 * LOCAL-AGENT IMPORT — build a concrete, declarative import PLAN from the detailed bundles + the
 * user's selections. Pure: NO side effects, NO filesystem, NO network. The integrator executes each
 * action against the EXISTING sinks (Connect reuse for credentials, the MCP consent/probe path for
 * servers, a governed `.omega/instructions.md` block for instructions, the chat-config model pick).
 *
 * WHY a plan object rather than direct execution: separating "decide" from "do" keeps this track
 * unit-testable and read-only, and lets the onboarding UI show exactly what WILL happen before the
 * user commits. Every action is serializable.
 *
 * SECURITY: MCP servers are always planned `trusted: false` — importing a server must never make it
 * auto-spawn (see the S0 floor in `chat/config.ts`: MCP servers run as local processes with the user's
 * env BEFORE any approval). The user re-enables each explicitly after import.
 */
import { shownAddress } from "./settings-secrets.js";
import type {
  AgentImportables,
  AgentImportSelection,
  ImportAction,
  ImportPlan,
  ImportSelections,
  LocalAgentId
} from "./types.js";

/**
 * The Connect vendor whose credential the existing reuse path imports for a given agent. That path
 * (`omega auth login --openai --reuse`) imports a Codex login only; the full-screen menu does not offer it.
 */
const AGENT_CREDENTIAL_VENDOR: Partial<Record<LocalAgentId, string>> = {
  codex: "openai"
  // claude-code: none — Omega never reads or imports a Claude Code login; a Claude
  //   subscription runs through Claude Code itself (`omega code-worker chat --provider claude-code`).
  // gemini-cli: none — its Google login is not imported; Omega's Gemini chat takes GEMINI_API_KEY or a
  //   Google key stored with `/login` (Q-e).
  // cursor: none — its auth is not a provider key Omega reuses.
};

/**
 * Turn the detailed importables + selections into a plan. `bundles` is the output of
 * `collectLocalAgentImportables` (the readers); it carries the server/instruction detail the actions
 * need. Selections default to NOT importing a category unless it is explicitly chosen.
 */
export function buildImportPlan(
  bundles: readonly AgentImportables[],
  selections: ImportSelections
): ImportPlan {
  const byId = new Map<LocalAgentId, AgentImportables>();
  for (const bundle of bundles) {
    byId.set(bundle.id, bundle);
  }
  const actions: ImportAction[] = [];
  const skipped: string[] = [];

  for (const selection of selections.agents) {
    const bundle = byId.get(selection.id);
    if (bundle === undefined) {
      skipped.push(`${selection.id}: not in scan`);
      continue;
    }
    appendCredentialAction(actions, skipped, bundle, selection);
    appendMcpActions(actions, skipped, bundle, selection);
    appendInstructionActions(actions, skipped, bundle, selection);
    appendModelPrefAction(actions, skipped, bundle, selection);
  }

  return {
    actions,
    summary: {
      credentials: actions.filter((a) => a.kind === "credentials").length,
      mcpServers: actions.filter((a) => a.kind === "mcpServer").length,
      instructions: actions.filter((a) => a.kind === "instruction").length,
      modelPref: actions.filter((a) => a.kind === "modelPref").length
    },
    skipped
  };
}

function appendCredentialAction(
  actions: ImportAction[],
  skipped: string[],
  bundle: AgentImportables,
  selection: AgentImportSelection
): void {
  if (selection.credentials !== true) {
    return;
  }
  const vendor = AGENT_CREDENTIAL_VENDOR[bundle.id];
  if (vendor === undefined) {
    skipped.push(`${bundle.id}: no reusable credential vendor`);
    return;
  }
  if (bundle.credentials !== "present") {
    skipped.push(`${bundle.id}: credentials selected but none detected`);
    return;
  }
  actions.push({ kind: "credentials", agentId: bundle.id, vendor, via: "reuse" });
}

function appendMcpActions(
  actions: ImportAction[],
  skipped: string[],
  bundle: AgentImportables,
  selection: AgentImportSelection
): void {
  const chosen = selectByName(selection.mcpServers, bundle.mcpServers, (s) => s.name);
  if (chosen === undefined) {
    return;
  }
  if (chosen.length === 0) {
    skipped.push(`${bundle.id}: MCP servers selected but none available`);
    return;
  }
  for (const server of chosen) {
    // trusted:false is a HARD invariant — an imported server must not auto-spawn.
    actions.push({ kind: "mcpServer", agentId: bundle.id, server, trusted: false });
  }
}

function appendInstructionActions(
  actions: ImportAction[],
  skipped: string[],
  bundle: AgentImportables,
  selection: AgentImportSelection
): void {
  const chosen = selectByName(selection.instructions, bundle.instructions, (i) => i.sourcePath);
  if (chosen === undefined) {
    return;
  }
  if (chosen.length === 0) {
    skipped.push(`${bundle.id}: instructions selected but none available`);
    return;
  }
  for (const instruction of chosen) {
    actions.push({ kind: "instruction", agentId: bundle.id, instruction, target: ".omega/instructions.md" });
  }
}

function appendModelPrefAction(
  actions: ImportAction[],
  skipped: string[],
  bundle: AgentImportables,
  selection: AgentImportSelection
): void {
  if (selection.modelPref !== true) {
    return;
  }
  if (bundle.modelPref === undefined) {
    skipped.push(`${bundle.id}: model preference selected but none detected`);
    return;
  }
  const { model, provider } = bundle.modelPref;
  actions.push({
    kind: "modelPref",
    agentId: bundle.id,
    model,
    ...(provider !== undefined ? { provider } : {})
  });
}

/**
 * Resolve a `boolean | string[]` selection against a list keyed by `name`:
 *   - `undefined`/`false` ⇒ `undefined` (category not selected)
 *   - `true` ⇒ the whole list
 *   - `string[]` ⇒ only the items whose key is listed (order follows the source list)
 */
function selectByName<T>(
  selection: boolean | readonly string[] | undefined,
  items: readonly T[],
  key: (item: T) => string
): readonly T[] | undefined {
  if (selection === undefined || selection === false) {
    return undefined;
  }
  if (selection === true) {
    return items;
  }
  const wanted = new Set(selection);
  return items.filter((item) => wanted.has(key(item)));
}

/**
 * A human, structured one-liner per action for a confirmation screen. MCP env/header VALUES are never
 * rendered — only their names — mirroring the world-import preview discipline.
 */
export function describeImportAction(action: ImportAction): string {
  switch (action.kind) {
    case "credentials":
      return `reuse ${action.vendor} login from ${action.agentId}`;
    case "mcpServer": {
      const { server } = action;
      const { url, command } = server.written ?? server;
      const target = server.transport === "http" ? shownAddress(url ?? "") : command ?? "(command)";
      const envKeys = server.env !== undefined ? Object.keys(server.env) : [];
      const envNote = envKeys.length > 0 ? ` · env: ${envKeys.join(", ")}` : "";
      return `add MCP server "${server.name}" (${server.transport}: ${target}${envNote}) — disabled until you enable it`;
    }
    case "instruction":
      return `append instructions from ${action.instruction.sourcePath} (${action.instruction.chars} chars) → ${action.target}`;
    case "modelPref":
      return `set model preference → ${action.provider !== undefined ? `${action.provider}/` : ""}${action.model}`;
    default:
      return "unknown action";
  }
}

/** A multi-line, structured preview of the whole plan (for a confirmation prompt). */
export function formatImportPlan(plan: ImportPlan): string {
  if (plan.actions.length === 0) {
    return `nothing selected to import${plan.skipped.length > 0 ? ` (${plan.skipped.join("; ")})` : ""}.`;
  }
  const lines = ["import plan — dry run, nothing written yet:"];
  for (const action of plan.actions) {
    lines.push(`  · ${describeImportAction(action)}`);
  }
  for (const note of plan.skipped) {
    lines.push(`  ▲ ${note}`);
  }
  return lines.join("\n");
}
