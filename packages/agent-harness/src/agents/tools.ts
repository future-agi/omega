import { defineTool, GoalStack, createCorePersonalTools, type GoalStackSnapshot, type JsonObject, type JsonValue, type ToolDefinition } from "@omega/core";
import type { OmegaAgentTodoState, OmegaAgentToolBundle, OmegaTodoItem } from "./types.js";
import { workspaceSearchTool, workspaceGlobTool, type WorkspaceRetrievalOptions } from "./search.js";
import { replaceExactWorkspaceText } from "./edit-text.js";
import { WORKSPACE_FILE_BYTES } from "./workspace.js";

/**
 * Structural stand-in for the facade's `OmegaAgentOutcome` (types.ts, PK-AH-FACADE), field for field. Swap it for
 * the `./types.js` import once that type lands. A declaration is the model's statement, never verification.
 */
type OmegaAgentOutcome = {
  readonly protocol: "omega-agent-outcome/v1";
  readonly kind: "done" | "blocked" | "needs_input" | "infeasible" | "partial";
  readonly reasons: readonly string[];
  readonly unresolved?: readonly string[];
  readonly questions?: readonly string[];
};
type OutcomeSink = { readonly agentId: string; readonly declare: (value: OmegaAgentOutcome) => void };
const OUTCOME_FIELDS = ["kind", "reasons", "unresolved", "questions"];

function outcomeStrings(input: JsonObject, key: string): readonly string[] {
  const value = input[key];
  if (!Array.isArray(value) || value.length > 8) throw new Error("Invalid outcome array");
  const copy: string[] = [];
  for (const member of value) {
    if (typeof member !== "string" || member.trim().length === 0 || member.length > 300) throw new Error("Invalid outcome text");
    copy.push(member);
  }
  return Object.freeze(copy);
}

/** Host-gated: exists only when the facade passes a sink for this invocation. */
function outcomeTool(sink: OutcomeSink): ToolDefinition {
  return defineTool({
    name: "omega_finish", description: "Declare this invocation's outcome explicitly; this is not verification.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["done", "blocked", "needs_input", "infeasible", "partial"] },
      reasons: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 300 } },
      unresolved: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 300 } },
      questions: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 300 } }
    }, required: ["kind", "reasons"], additionalProperties: false },
    annotations: { readOnly: true, risk: "low", approval: { mode: "never" }, metadata: { executionOrder: "serial" } },
    execute(input, context): JsonValue {
      context.signal?.throwIfAborted();
      if (context.agent.id !== sink.agentId) throw new Error("Only the invocation's main agent may declare its outcome");
      if (Object.keys(input).some((key) => !OUTCOME_FIELDS.includes(key))) throw new Error("Unknown outcome field");
      const kind = input.kind;
      if (kind !== "done" && kind !== "blocked" && kind !== "needs_input" && kind !== "infeasible" && kind !== "partial") throw new Error("Invalid outcome kind");
      const value = Object.freeze<OmegaAgentOutcome>({ protocol: "omega-agent-outcome/v1", kind, reasons: outcomeStrings(input, "reasons"),
        ...(input.unresolved !== undefined ? { unresolved: outcomeStrings(input, "unresolved") } : {}),
        ...(input.questions !== undefined ? { questions: outcomeStrings(input, "questions") } : {}) });
      context.signal?.throwIfAborted();
      sink.declare(value);
      return { protocol: value.protocol, kind: value.kind, accepted: true };
    }
  });
}

function stringField(input: JsonObject, name: string, allowWhitespace = false): string {
  const value = input[name];
  if (typeof value !== "string" || (allowWhitespace ? value : value.trim()).length === 0) throw new Error(`${name} must be a non-empty string`);
  return value;
}

function todoStateOf(stack: GoalStack): OmegaAgentTodoState {
  const open = stack.openFrames().map((f): OmegaTodoItem => ({ id: f.id, title: f.goal,
    status: f.lastProgressTurn === f.openedTurn ? "pending" : "in_progress",
    ...(f.note !== undefined ? { note: f.note } : {}) }));
  const closed = stack.closedFrames().map((f): OmegaTodoItem => ({ id: f.id, title: f.goal,
    status: f.status === "done" ? "completed" : "blocked", ...(f.note !== undefined ? { note: f.note } : {}) }));
  return { protocol: "omega-agent-todos/v1", items: [...open, ...closed] };
}

/** The public todo view of a validated snapshot. */
export function todoStateFromSnapshot(goals: GoalStackSnapshot, maxTodoItems: number): OmegaAgentTodoState {
  return todoStateOf(GoalStack.restore(goals, { maxOpenFrames: maxTodoItems, maxClosedHistory: maxTodoItems * 2 }));
}

/** GoalStack remains the bookkeeping engine; ordinal progress separates add/start within one turn. */
export function createOmegaAgentTools(options: {
  readonly maxTodoItems: number;
  /** Host-only; absent keeps omega_finish unregistered. Wired by the facade, never by model or env input. */
  readonly outcome?: OutcomeSink;
  readonly onTodo: (state: OmegaAgentTodoState) => void;
  /** A validated named-session snapshot: ids, completion state and next-id allocation continue exactly. */
  readonly restore?: { readonly ordinal: number; readonly goals: GoalStackSnapshot };
  /** Opt-in batteries (memory tools), appended after the workspace tools. */
  readonly extra?: readonly ToolDefinition[];
  /** Host-only opt-in; the workspace must be constructed with the same retrieval caps. */
  readonly retrievalV2?: WorkspaceRetrievalOptions;
}): OmegaAgentToolBundle {
  if (options.extra?.some((tool) => tool.name === "omega_finish")) throw new Error("Reserved outcome tool name");
  let finish: ToolDefinition | undefined;
  if (options.outcome !== undefined) {
    const { agentId, declare } = options.outcome;
    if (typeof agentId !== "string" || agentId.length === 0 || typeof declare !== "function") throw new Error("Invalid outcome sink");
    finish = outcomeTool(Object.freeze({ agentId, declare }));
  }
  const bounds = { maxOpenFrames: options.maxTodoItems, maxClosedHistory: options.maxTodoItems * 2 };
  const stack = options.restore ? GoalStack.restore(options.restore.goals, bounds) : new GoalStack(bounds);
  let ordinal = options.restore?.ordinal ?? 0;
  const todoState = (): OmegaAgentTodoState => todoStateOf(stack);
  const todo = defineTool({
    name: "omega_todo",
    description: "Maintain this run's bounded plan. Add/start/complete/block/note a todo; list inspects it. Block closes a todo. Older closed history is evicted.",
    inputSchema: { type: "object", properties: {
      action: { type: "string", enum: ["add", "start", "complete", "block", "note", "list"] },
      title: { type: "string", maxLength: 500 }, id: { type: "string" }, note: { type: "string", maxLength: 500 }
    }, required: ["action"], additionalProperties: false },
    annotations: { readOnly: true, risk: "low", approval: { mode: "never" }, metadata: { executionOrder: "serial" } },
    execute(input, context): JsonValue {
      context.signal?.throwIfAborted();
      const action = stringField(input, "action");
      const turn = ++ordinal;
      const target = { ...(typeof input.id === "string" ? { id: input.id } : {}),
        ...(typeof input.note === "string" ? { note: input.note } : {}), turn };
      if (action === "add") {
        if (stack.depth() >= options.maxTodoItems) throw new Error("Open todo limit reached; close a todo first");
        stack.push({ goal: stringField(input, "title"), turn });
      } else if (action === "start" || action === "note") {
        if (!stack.noteProgress(target)) throw new Error("Unknown open todo id");
      } else if (action === "complete" || action === "block") {
        if (!stack.pop({ ...target, status: action === "complete" ? "done" : "abandoned" })) throw new Error("Unknown open todo id");
      } else if (action !== "list") throw new Error("Unknown todo action");
      const state = todoState();
      options.onTodo(state);
      return { protocol: state.protocol, items: state.items.map((item) => ({ ...item })) };
    }
  });
  const edit = defineTool({
    name: "workspace_edit", description: "Replace one exact text occurrence in a workspace file, after approval.", mutating: true,
    inputSchema: { type: "object", properties: { path: { type: "string" }, oldText: { type: "string", minLength: 1 }, newText: { type: "string" } }, required: ["path", "oldText", "newText"], additionalProperties: false },
    annotations: { destructive: true, risk: "high", approval: { mode: "always" } },
    async execute(input, context): Promise<JsonValue> {
      const file = stringField(input, "path"), oldText = stringField(input, "oldText", true);
      if (typeof input.newText !== "string") throw new Error("newText must be a string");
      if (!context.sandbox.readFileBytes) throw new Error("Workspace edit requires bounded byte reads");
      const before = await context.sandbox.readFileBytes(file, WORKSPACE_FILE_BYTES + 1);
      if (before.byteLength > WORKSPACE_FILE_BYTES) throw new Error("Workspace file exceeds 256000-byte limit");
      const after = replaceExactWorkspaceText(before, oldText, input.newText);
      context.signal?.throwIfAborted();
      await context.sandbox.writeFile(file, after);
      return { path: file, replaced: 1 };
    }
  });
  // Do not build the legacy full-access toolkit: it includes shell-backed grep/find and strips gates.
  const files = createCorePersonalTools({ maxContentChars: 40_000, maxListEntries: 200,
    fileWriteApproval: { mode: "always", reason: "Writing changes a workspace file" }
  }).filter((tool) => ["file_list", "file_read", "file_write"].includes(tool.name));
  return { tools: [...files, workspaceSearchTool(options.retrievalV2), ...(options.retrievalV2?.enabled === true ? [workspaceGlobTool(options.retrievalV2)] : []), edit, todo, ...(finish ? [finish] : []), ...(options.extra ?? [])], todoState, todoSnapshot: () => ({ ordinal, goals: stack.snapshotState() }) };
}

/**
 * Fixed capability classes, NOT derived from an offered-tool allowlist or caller annotations. Memory
 * recall is a read (its own gate still applies); a memory write is an external effect like a file
 * write: it needs a per-call approval and, if started but not committed, marks the session interrupted.
 */
// omega_finish is intentionally NOT globally classified; the enabled facade registers its read class per invocation.
export const WORKSPACE_READ_TOOLS = new Set(["file_list", "file_read", "workspace_search", "workspace_glob", "omega_todo", "memory_recall"]);
export const WORKSPACE_WRITE_TOOLS = new Set(["file_write", "workspace_edit", "memory_remember"]);
