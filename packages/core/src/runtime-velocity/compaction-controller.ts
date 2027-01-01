/**
 * When to shorten a conversation, and what must stay when it is.
 *
 * Two limits pull in opposite directions. Shortening early throws away a cached prefix: everything behind the first
 * change is written to the cache again, which only pays back over later requests. Shortening late risks a request that
 * the provider refuses. So a cut is made when it pays back, or when the window will soon force it, and never otherwise.
 *
 * Everything here is arithmetic on declared limits, prices and token counts.
 */
import { ownField } from "../own-fields.js";
import type { JsonObject, Message, ToolCall } from "../types.js";
import type { CacheRates } from "./cache-ttl-policy.js";

/** A reply reserve never takes more than this share of the window, however large the declared reply limit is. */
const MAX_RESERVE_SHARE = 0.25;
/** Room for the error of a token estimate, as a share of the window. */
const SAFETY_SHARE = 0.03;
/** The share of the safe budget at which a summary is written, and the share at which nothing may wait any longer. */
export const COMPACT_AT_BUDGET_SHARE = 0.75;
export const FORCE_COMPACT_AT_BUDGET_SHARE = 0.88;

/** The token counts that {@link safeInputBudget} works from. */
export interface InputBudgetOptions {
  readonly windowTokens: number;
  /** The reply limit the route declares or the request asks for. */
  readonly replyTokens?: number | undefined;
  readonly safetyTokens?: number | undefined;
}

/** The most input a request may hold: the window, less the reply reserve, less the safety room. */
export function safeInputBudget(options: InputBudgetOptions): number {
  const window = Math.max(0, options.windowTokens);
  const reserve = Math.min(Math.max(0, options.replyTokens ?? 0), window * MAX_RESERVE_SHARE);
  const safety = Math.max(0, options.safetyTokens ?? window * SAFETY_SHARE);
  return Math.max(0, Math.floor(window - reserve - safety));
}

/** What a cut does to a cached conversation, in tokens, and the cache prices to weigh it with. */
export interface EvictionPlan {
  /** Tokens kept behind the first change. All of them are written to the cache again. */
  readonly rewrittenTokens: number;
  /** Tokens that leave the conversation, and so are not read by any later request. */
  readonly droppedTokens: number;
  readonly rates: CacheRates;
}

/**
 * How many later requests an eviction needs before it has saved what it cost:
 * `(write - read) / read * rewritten / dropped`. Infinite when it drops nothing.
 */
export function evictionBreakEvenRequests(plan: EvictionPlan): number {
  if (plan.droppedTokens <= 0) return Number.POSITIVE_INFINITY;
  const { read, write } = plan.rates;
  if (write <= read) return 0;
  if (read <= 0) return Number.POSITIVE_INFINITY;
  return (((write - read) / read) * Math.max(0, plan.rewrittenTokens)) / plan.droppedTokens;
}

/**
 * How many requests a run probably still makes. A run says nothing about its end, so the estimate is that it lasts as
 * long again as it has lasted, within the turns it may still take.
 */
export function expectedRemainingRequests(requestsSoFar: number, turnsLeft?: number): number {
  return Math.max(0, Math.min(requestsSoFar, turnsLeft ?? Number.POSITIVE_INFINITY));
}

/** A conversation as {@link decideCompaction} sees it: its limits, its size and the requests still expected. */
export interface CompactionState extends InputBudgetOptions {
  readonly usedTokens: number;
  readonly expectedRequests: number;
  /** What the cut would do. Without it only the window decides. */
  readonly eviction?: EvictionPlan | undefined;
}

/** Whether to shorten the conversation, why, and the safe input budget that was compared with. */
export interface CompactionDecision {
  readonly action: "wait" | "compact" | "force";
  readonly reason: "below_budget" | "not_paid_back" | "pays_back" | "window" | "hard_cap";
  readonly budgetTokens: number;
}

/**
 * Whether to shorten the conversation now.
 *
 * - From {@link FORCE_COMPACT_AT_BUDGET_SHARE} of the safe budget on, always.
 * - From {@link COMPACT_AT_BUDGET_SHARE} on, when the cut pays back, or when the run at its present pace reaches the hard
 *   cap before it ends.
 * - Below that, only a cut that pays back.
 */
export function decideCompaction(state: CompactionState): CompactionDecision {
  const budgetTokens = safeInputBudget(state);
  const share = budgetTokens > 0 ? state.usedTokens / budgetTokens : 1;
  if (share >= FORCE_COMPACT_AT_BUDGET_SHARE)
    return { action: "force", reason: "hard_cap", budgetTokens };
  if (state.eviction !== undefined) {
    const needed = evictionBreakEvenRequests(state.eviction);
    if (state.expectedRequests > needed)
      return { action: "compact", reason: "pays_back", budgetTokens };
  }
  if (share < COMPACT_AT_BUDGET_SHARE) {
    const reason = state.eviction === undefined ? "below_budget" : "not_paid_back";
    return { action: "wait", reason, budgetTokens };
  }
  return { action: "compact", reason: "window", budgetTokens };
}

/** What a shortened conversation has to carry on, whatever else leaves it. */
export interface StateCapsule {
  readonly goal: string;
  readonly filesChanged: readonly string[];
  readonly checksRun: readonly string[];
  readonly unresolvedErrors: readonly string[];
  readonly nextAction?: string | undefined;
}

const CAPSULE_ITEMS = 20;
const CAPSULE_ITEM_CHARS = 240;
const CAPSULE_GOAL_CHARS = 2_000;

const shortened = (text: string, most: number): string => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= most
    ? line
    : `${line.slice(0, most - 1).replace(/[\ud800-\udbff]$/u, "")}…`;
};

/** The capsule as text, each list bounded to its newest entries. Empty sections are left out. */
export function renderStateCapsule(capsule: StateCapsule): string {
  const list = (title: string, items: readonly string[]): string[] => {
    const unique = [...new Set(items.map((item) => shortened(item, CAPSULE_ITEM_CHARS)))];
    const kept = unique.filter((item) => item !== "").slice(-CAPSULE_ITEMS);
    if (kept.length === 0) return [];
    const older = unique.length - kept.length;
    const note = older > 0 ? [`- (${older} earlier not listed)`] : [];
    return [`${title}:`, ...note, ...kept.map((item) => `- ${item}`)];
  };
  return [
    `Goal: ${shortened(capsule.goal, CAPSULE_GOAL_CHARS)}`,
    ...list("Files changed", capsule.filesChanged),
    ...list("Checks run", capsule.checksRun),
    ...list("Unresolved errors", capsule.unresolvedErrors),
    ...(capsule.nextAction === undefined || capsule.nextAction.trim() === ""
      ? []
      : [`Next action: ${shortened(capsule.nextAction, CAPSULE_ITEM_CHARS)}`]),
  ].join("\n");
}

/** Omega's own tools that change a file, and those that run a command. */
const FILE_TOOLS: ReadonlySet<string> = new Set([
  ...["file_write", "edit_file", "file_edit", "file_move", "file_delete", "apply_patch"],
]);
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["shell", "bash", "terminal_exec"]);

interface Step {
  readonly call: ToolCall;
  readonly error?: string;
}

function resultFields(content: Message["content"]): JsonObject | undefined {
  if (typeof content !== "string" || !content.trimStart().startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(content);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as JsonObject)
      : undefined;
  } catch {
    return undefined;
  }
}

function errorOf(content: Message["content"]): string | undefined {
  const fields = resultFields(content);
  if (fields === undefined) return undefined;
  const error = ownField(fields, "error");
  const exitCode = ownField(fields, "exitCode");
  if (typeof error === "string" && error !== "") return error;
  if (typeof exitCode === "number" && exitCode !== 0) return `exit code ${exitCode}`;
  return ownField(fields, "ok") === false ? "failed" : undefined;
}

function answeredSteps(messages: readonly Message[]): Step[] {
  const open = new Map<string, ToolCall>();
  const steps: Step[] = [];
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) open.set(call.id, call);
    if (message.role !== "tool" || message.toolCallId === undefined) continue;
    const call = open.get(message.toolCallId);
    if (call === undefined) continue;
    open.delete(message.toolCallId);
    const error = errorOf(message.content);
    steps.push(error === undefined ? { call } : { call, error });
  }
  return steps;
}

const text = (call: ToolCall, key: string): string | undefined => {
  const value = ownField(call.arguments, key);
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
};
const named = (call: ToolCall): string =>
  `${call.name} ${text(call, "path") ?? text(call, "command") ?? ""}`.trim();

/** What `messages` show of the work so far, read from the calls and their results without a model. */
export function stateCapsuleOf(goal: string, messages: readonly Message[]): StateCapsule {
  const steps = answeredSteps(messages);
  const lastByAction = new Map<string, Step>();
  for (const step of steps) lastByAction.set(named(step.call), step);
  const lastWords = messages
    .filter(
      ({ role, content }) =>
        role === "assistant" && typeof content === "string" && content.trim() !== "",
    )
    .at(-1);
  return {
    goal,
    filesChanged: steps.flatMap(({ call, error }) =>
      error === undefined && FILE_TOOLS.has(call.name) ? (text(call, "path") ?? []) : [],
    ),
    checksRun: steps.flatMap(({ call, error }) => {
      const command = COMMAND_TOOLS.has(call.name) ? text(call, "command") : undefined;
      return command === undefined ? [] : [`${command} (${error ?? "ok"})`];
    }),
    unresolvedErrors: [...lastByAction.values()].flatMap(({ call, error }) =>
      error === undefined ? [] : [`${named(call)}: ${error}`],
    ),
    nextAction: lastWords?.content as string | undefined,
  };
}

/** The capsule of `messages` as the text of a progress summary. */
export function stateCapsuleSummary(goal: string, messages: readonly Message[]): string {
  return renderStateCapsule(stateCapsuleOf(goal, messages));
}
