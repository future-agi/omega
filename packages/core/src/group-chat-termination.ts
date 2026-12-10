import type { GroupChatMessage } from "./group-chat.js";
import { types as utilTypes } from "node:util";
import { ownField } from "./own-fields.js";
import type { AgentId } from "./types.js";

const capturedIsPromise = utilTypes.isPromise;
const capturedThen = Promise.prototype.then;
const capturedApply = Reflect.apply;

/** A single run's visible winners and counters, never task text, tools, raw output or losing bids. */
export interface TerminationContext {
  readonly transcript: readonly GroupChatMessage[];
  /** Monotonic milliseconds since this group chat run started; checked only after committed turns. */
  readonly elapsedMs: number;
  /** Reported tokens across completed bids (including losers and known structured-output failures). */
  readonly totalTokens: number;
}

/** A non-stop decision has undefined reason; a stop decision requires a non-empty reason. */
export interface TerminationDecision {
  readonly stop: boolean;
  readonly reason: string | undefined;
}

/** Synchronous evaluator. Group chat and compositions supply isolated copies; exceptions propagate unless aborted. */
export type TerminationCondition = (context: TerminationContext) => TerminationDecision;

/** Optional exact agent-id filter for textMention; copied at construction. An empty filter matches nothing. */
export interface TextMentionOptions {
  readonly fromAgents?: readonly AgentId[];
}

/** Stop at n visible winner messages (positive safe integer). Reason: "maxMessages". */
export function maxMessages(n: number): TerminationCondition {
  positiveInteger(n, "maxMessages");
  return leaf("maxMessages", (context) => context.transcript.length >= n);
}

/** Case-sensitive, literal substring in winner.message only. Reason: "textMention". Empty text is invalid. */
export function textMention(text: string, options: TextMentionOptions = {}): TerminationCondition {
  if (typeof text !== "string" || text.length === 0) throw new TypeError("textMention requires non-empty text.");
  const declared = ownField(options, "fromAgents");
  let agents: Set<AgentId> | undefined;
  if (declared !== undefined) {
    if (!Array.isArray(declared)) throw new TypeError("textMention fromAgents must be an array of non-empty agent ids.");
    agents = new Set();
    const length = ownField(declared, "length") ?? 0;
    for (let i = 0; i < length; i += 1) {
      const id = ownField(declared, i);
      if (typeof id !== "string" || id.trim().length === 0) throw new TypeError("textMention fromAgents must contain non-empty agent ids.");
      agents.add(id);
    }
  }
  return leaf("textMention", (context) => context.transcript.some((entry) =>
    (agents === undefined || agents.has(entry.agentId)) && entry.message.includes(text)));
}

/** Stop when elapsedMs >= ms (finite, non-negative). No timers or background cancellation. Reason: "timeout". */
export function timeout(ms: number): TerminationCondition {
  nonNegative(ms, "timeout");
  return leaf("timeout", (context) => context.elapsedMs >= ms);
}

/** Stop when totalTokens >= n (positive safe integer). Missing reported usage counts as zero. Reason: "tokenBudget". */
export function tokenBudget(n: number): TerminationCondition {
  positiveInteger(n, "tokenBudget");
  return leaf("tokenBudget", (context) => context.totalTokens >= n);
}

/** Read signal.aborted on evaluation, without listeners. This does not cancel bids. Reason: "externalStop". */
export function externalStop(signal: AbortSignal): TerminationCondition {
  if (signal === null || typeof signal !== "object" || typeof ownField(signal, "aborted") !== "boolean"
    || typeof ownField(signal, "addEventListener") !== "function" || typeof ownField(signal, "removeEventListener") !== "function") {
    throw new TypeError("externalStop requires an AbortSignal.");
  }
  return leaf("externalStop", () => ownField(signal, "aborted") === true);
}

/**
 * All children must stop. Left-to-right, short circuits on false. Reason: `and(r1, r2, ...)`.
 * Requires at least one child; the entire composed tree is limited to 16 nodes, including this node.
 */
export function and(...conditions: TerminationCondition[]): TerminationCondition {
  return compose("and", conditions);
}

/**
 * First stopping child wins, including its reason. Left-to-right short circuit; all false gives no reason.
 * Requires at least one child; the entire composed tree is limited to 16 nodes, including this node.
 */
export function or(...conditions: TerminationCondition[]): TerminationCondition {
  return compose("or", conditions);
}

// Construction metadata only, never per-run state. Opaque user callbacks count as one node.
const nodeCounts = new WeakMap<TerminationCondition, number>();

function compose(kind: "and" | "or", declared: readonly TerminationCondition[]): TerminationCondition {
  if (declared.length === 0) throw new TypeError(`${kind} requires at least one condition.`);
  let nodes = 1;
  const children: TerminationCondition[] = [];
  for (const child of declared) {
    if (typeof child !== "function") throw new TypeError("Termination conditions must be synchronous functions.");
    nodes += nodeCounts.get(child) ?? 1;
    if (nodes > 16) throw new TypeError("Termination composition is limited to 16 total nodes (including compositions).");
    children.push(child);
  }
  const condition: TerminationCondition = (input) => {
    const context = copyContext(input);
    const reasons: string[] = [];
    for (const child of children) {
      const decision = evaluateTermination(child, context);
      if (kind === "or" && decision.stop) return decision;
      if (kind === "and" && !decision.stop) return decision;
      if (decision.reason !== undefined) reasons.push(decision.reason);
    }
    return kind === "and" ? { stop: true, reason: `and(${reasons.join(", ")})` } : { stop: false, reason: undefined };
  };
  nodeCounts.set(condition, nodes);
  return condition;
}

function leaf(reason: string, check: (context: TerminationContext) => boolean): TerminationCondition {
  return (input) => check(copyContext(input)) ? { stop: true, reason } : { stop: false, reason: undefined };
}

/** Internal shared validation boundary for custom evaluators, including composition children. */
export function evaluateTermination(condition: TerminationCondition, context: TerminationContext): TerminationDecision {
  const result: unknown = condition(copyContext(context));
  // An async evaluator is refused, but its promise is observed first so a rejection is never unhandled. isPromise
  // recognizes native Promises from any realm without walking prototypes; the observer is attached through the
  // module-captured native then, never through the result's own (overridable) method.
  if (capturedIsPromise(result)) {
    try { capturedApply(capturedThen, result, [undefined, () => undefined]); } catch { /* refusal below still applies */ }
    throw new TypeError("Termination condition must return { stop, reason } synchronously.");
  }
  if (result === null || typeof result !== "object") throw new TypeError("Termination condition must return { stop, reason } synchronously.");
  const stop = ownField(result, "stop");
  const reason = ownField(result, "reason");
  if (typeof stop !== "boolean" || (stop ? typeof reason !== "string" || reason.length === 0 : reason !== undefined)) {
    throw new TypeError("Termination decision requires boolean stop and a non-empty reason only when stopping.");
  }
  return { stop, reason: reason as string | undefined };
}

function copyContext(input: TerminationContext): TerminationContext {
  const elapsedMs = ownField(input, "elapsedMs");
  const totalTokens = ownField(input, "totalTokens");
  nonNegative(elapsedMs, "elapsedMs");
  nonNegative(totalTokens, "totalTokens");
  const declared = ownField(input, "transcript");
  if (!Array.isArray(declared)) throw new TypeError("Termination transcript must be an array of visible messages.");
  const transcript: GroupChatMessage[] = [];
  const length = ownField(declared, "length") ?? 0;
  for (let i = 0; i < length; i += 1) {
    const entry = ownField(declared, i);
    if (entry === null || typeof entry !== "object") throw new TypeError("Invalid termination transcript message.");
    const agentId = ownField(entry, "agentId");
    const message = ownField(entry, "message");
    const score = ownField(entry, "score");
    const turn = ownField(entry, "turn");
    if (typeof agentId !== "string" || agentId.trim().length === 0 || typeof message !== "string"
      || typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1
      || typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 1) {
      throw new TypeError("Invalid termination transcript message.");
    }
    transcript.push({ agentId, message, score, turn });
  }
  return { transcript, elapsedMs, totalTokens };
}

function positiveInteger(value: unknown, name: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer.`);
  }
}

function nonNegative(value: unknown, name: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a finite non-negative number.`);
  }
}
