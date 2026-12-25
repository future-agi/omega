import { createHash } from "node:crypto";
import { ownField, ownJsonCopy } from "../own-fields.js";
import {
  ExplorationController,
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
} from "@omega/core";

/** The tools whose primary purpose is discovering workspace context. */
export const CHAT_EXPLORATION_TOOL_NAMES = new Set([
  "file_read",
  "file_list",
  "file_search",
  "grep",
  "find_files",
]);

const RUN_CONTEXT_KEY = "explorationBudget";
const MIN_EXPLORATION_CALLS = 12;
const MAX_EXPLORATION_CALLS = 24;
const CALLS_PER_REQUEST_CHUNK = 180;
const MAX_TARGET_FILE_BONUS = 8;

export interface ChatExplorationBudgetClaim {
  readonly allowed: boolean;
  readonly remaining: number;
  /** Why a repeated call is refused, if what it would return is unchanged. */
  readonly notice?: string;
  /** Advice for the model on the first new call past the limit; the call itself still runs. */
  readonly hint?: string;
}

export interface ChatExplorationBudget {
  /** Calls before the model is reminded to use what it has. Never a cap: a wide task may need many more. */
  readonly limit: number;
  readonly requestLength: number;
  readonly targetFiles: readonly string[];
  readonly used: number;
  claim(toolName: string, input: JsonObject): ChatExplorationBudgetClaim;
  /** Notes what the call returned, and says whether the same call returned the same the last time. */
  unchanged(toolName: string, input: JsonObject, result: JsonValue): boolean;
  /** Another tool ran (an edit, a command): a read repeated after it can see new content, so it starts afresh. */
  noteChange(): void;
}

interface MutableChatExplorationBudget extends ChatExplorationBudget {
  controller: ExplorationController;
  used: number;
}

function targetFilesInRequest(request: string): string[] {
  // One pass over each whole path-like run: a pasted log full of `-` or `.` rules must not backtrack.
  const files = (request.match(/[\w./-]+/g) ?? []).flatMap(
    (run) => /^.*[\w.-]\.[A-Za-z0-9]{1,8}(?!\w)/.exec(run)?.[0] ?? [],
  );
  return [...new Set(files)].slice(0, 8);
}

/**
 * Keep a small task-aware budget without trying to infer the task's solution. Longer requests and
 * explicit file targets get more room; an unscoped small request gets its reminder after twelve discovery calls.
 */
export function estimateChatExplorationCalls(request: string): number {
  const normalized = request.trim();
  const targetBonus = Math.min(MAX_TARGET_FILE_BONUS, targetFilesInRequest(normalized).length * 2);
  const requestBonus = Math.min(8, Math.floor(normalized.length / CALLS_PER_REQUEST_CHUNK));
  return Math.min(
    MAX_EXPLORATION_CALLS,
    Math.max(MIN_EXPLORATION_CALLS, MIN_EXPLORATION_CALLS + requestBonus + targetBonus),
  );
}

/** The whole call, keys sorted: reading the next page (offset, limit) or another glob is a different operation. */
function operationKey(toolName: string, input: JsonObject): string {
  const { callId: _callId, ...arguments_ } = input;
  return `${toolName}:${JSON.stringify(ownJsonCopy(canonical(arguments_)))}`;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => [key, canonical(entry)]),
  );
}

function operationLabel(toolName: string, input: JsonObject): string {
  const path = typeof input.path === "string" && input.path.trim().length > 0 ? input.path : ".";
  const query =
    typeof input.query === "string" && input.query.trim().length > 0 ? ` query=${input.query}` : "";
  return textStart(`${toolName} ${path}${query}`, 240);
}

function explorationHint(budget: ChatExplorationBudget): string {
  return `${budget.used} read and search calls so far this turn. If what you have is enough, act on it; if the task needs more files, keep reading. Nothing is blocked.`;
}

const REPEATED_ROUTE_REFUSAL = "Exploration route stopped after repeated unchanged reads: ";

function repeatedRouteNotice(operation: string): string {
  return `${REPEATED_ROUTE_REFUSAL}${operation}. Choose a different path or query.`;
}

/** Whether `result` is this budget's refusal of a call it saw repeated: nothing ran, and nothing had changed. */
export function isRepeatedReadRefusal(result: ToolResult): boolean {
  return (
    !result.ok &&
    typeof result.error === "string" &&
    result.error.startsWith(REPEATED_ROUTE_REFUSAL)
  );
}

function budgetFromRunContext(runContext: object | undefined): ChatExplorationBudget | undefined {
  if (runContext === undefined || runContext === null || typeof runContext !== "object")
    return undefined;
  const candidate = (runContext as Record<string, unknown>)[RUN_CONTEXT_KEY];
  if (candidate === null || typeof candidate !== "object") return undefined;
  const budget = candidate as Partial<ChatExplorationBudget>;
  return typeof budget.claim === "function" &&
    typeof budget.noteChange === "function" &&
    typeof budget.unchanged === "function" &&
    typeof budget.limit === "number"
    ? (candidate as ChatExplorationBudget)
    : undefined;
}

export function createChatExplorationBudget(request: string): ChatExplorationBudget {
  const targetFiles = targetFilesInRequest(request);
  const returned = new Map<string, string>();
  const seen = new Set<string>();
  let hinted = false;
  const budget: MutableChatExplorationBudget = {
    limit: estimateChatExplorationCalls(request),
    requestLength: request.length,
    targetFiles,
    used: 0,
    controller: new ExplorationController({ deadRouteThreshold: 3 }),
    noteChange() {
      seen.clear();
      budget.controller = new ExplorationController({ deadRouteThreshold: 3 });
    },
    unchanged(toolName, input, result) {
      const key = operationKey(toolName, input);
      const digest = createHash("sha256")
        .update(JSON.stringify(result) ?? "")
        .digest("base64");
      const same = returned.get(key) === digest;
      returned.set(key, digest);
      return same;
    },
    claim(toolName, input) {
      const key = operationKey(toolName, input);
      budget.controller.observe({
        approachId: key,
        proven: false,
        errorDistance: 1,
        signals: [toolName, typeof input.path === "string" ? input.path : "."],
      });
      const decision = budget.controller.decide(key);
      if (decision.kind === "explore" || decision.kind === "abandon") {
        return {
          allowed: false,
          remaining: Math.max(0, budget.limit - budget.used),
          notice: repeatedRouteNotice(operationLabel(toolName, input)),
        };
      }

      budget.used += 1;
      // Never on a repeat: its result would look new, and the count of unchanged calls (repeated-call-stop.ts) start again.
      const hint = !hinted && budget.used > budget.limit && !seen.has(key);
      if (hint) hinted = true;
      seen.add(key);
      return {
        allowed: true,
        remaining: Math.max(0, budget.limit - budget.used),
        ...(hint ? { hint: explorationHint(budget) } : {}),
      };
    },
  };
  return budget;
}

/** `result` with the hint as a field; a result that is not an object, or has its own hint, is left as it is. */
function withHint(result: JsonValue, hint: string): JsonValue {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return result;
  return Object.hasOwn(result, "hint") ? result : { ...result, hint };
}

/** The calls each budget has seen of tools whose repeats the runtime answers itself. */
const answeredByRuntime = new WeakMap<ChatExplorationBudget, Set<string>>();

/**
 * Whether the runtime answers this repeated call itself (`repeatPolicy`): it looks again, and says "unchanged" when the
 * result is the same. Such a repeat is no step of the exploration, so the budget neither counts nor refuses it.
 */
function isRepeatForRuntime(
  budget: ChatExplorationBudget,
  tool: ToolDefinition,
  input: JsonObject,
): boolean {
  if (ownField(ownField(tool, "annotations") ?? {}, "repeatPolicy") === undefined) return false;
  const seen = answeredByRuntime.get(budget) ?? new Set<string>();
  answeredByRuntime.set(budget, seen);
  const key = operationKey(tool.name, input);
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

/**
 * Attach the task budget to the file-discovery tools. Every other tool only tells the budget it ran, so a file
 * re-read after an edit is not mistaken for an unchanged route. A repeated call always looks, because another program
 * can have changed the file: it is refused only when it returns what it returned the last time. A turn without a budget
 * in its run context, as a script's is, reads as often as it asks to.
 */
export function withChatExplorationBudget(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => {
    if (!CHAT_EXPLORATION_TOOL_NAMES.has(tool.name)) {
      if (typeof tool.execute !== "function") return tool;
      return {
        ...tool,
        async execute(input: JsonObject, context: ToolExecutionContext) {
          try {
            return await tool.execute(input, context);
          } finally {
            const budget = budgetFromRunContext(context.runContext);
            budget?.noteChange();
            // After a change the runtime gives a repeat in full, so it is a step of the exploration again.
            if (
              budget !== undefined &&
              ownField(ownField(tool, "annotations") ?? {}, "readOnly") !== true
            )
              answeredByRuntime.delete(budget);
          }
        },
      };
    }
    return {
      ...tool,
      async execute(input: JsonObject, context: ToolExecutionContext) {
        const budget = budgetFromRunContext(context.runContext);
        if (budget !== undefined && isRepeatForRuntime(budget, tool, input))
          return await tool.execute(input, context);
        const claim = budget?.claim(tool.name, input);
        const result = await tool.execute(input, context);
        const unchanged = budget?.unchanged(tool.name, input, result) === true;
        if (claim?.allowed === false && unchanged)
          throw new Error(claim.notice ?? "Repeated exploration call refused.");
        return claim?.hint === undefined ? result : withHint(result, claim.hint);
      },
    };
  });
}
import { textStart } from "../society/text-start.js";
