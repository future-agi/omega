import { isDeepStrictEqual } from "node:util";
import { handoffRoutePolicy } from "./handoff-route-policy.js";
import { hookErrorName } from "./hook-error-name.js";
import { ownField } from "./own-fields.js";
import { traceEvent } from "./tracing.js";
import type { AgentId, AgentSpec, JsonObject, Message, RunOutput, TraceSink } from "./types.js";

/**
 * What an agent lifecycle hook sees: ids and counts and no message text. A fresh frozen object per call.
 * `runId` is present once the hop's run has ended, so `onAgentStart` does not carry it.
 */
export interface AgentLifecycleContext {
  /** The agent this hop runs. For `onHandoff`, the agent handing off. */
  readonly agentId: AgentId;
  /** The hop's position in the chain: the first agent is 0. */
  readonly hop: number;
  /** The agents of this run so far, in order, ending with `agentId`. */
  readonly chain: readonly AgentId[];
  /** The hop's run id, once it has ended. */
  readonly runId?: string;
}

/** How a hop ended, as `onAgentEnd` reports it. */
export interface AgentLifecycleOutcome {
  /** `handoff` when the agent asked for a handoff (routed or not), `error` when its run threw. */
  readonly status: "completed" | "handoff" | "error";
  /** The handoff target the agent asked for. */
  readonly handoffTo?: AgentId;
  /** Tool results the hop's run produced. */
  readonly toolCalls: number;
}

/** The route `onHandoff` reports. */
export interface AgentHandoffEvent {
  readonly from: AgentId;
  readonly to: AgentId;
}

/**
 * Observe-only hooks of `app.run` and `session.run`, called in order at each agent hop: `onAgentStart`, then
 * `onAgentEnd`; between two hops `onHandoff` runs once the route is accepted, before the target starts. A hook cannot
 * change the run: a throw is caught and traced as `hook.failed` (hook name, agent id, hop, error class; no message),
 * and the return value is ignored. Awaited, so keep them short. A trace row for a hook that fails before its run
 * has ids is written when that run ends; a run that throws writes none.
 */
export interface AgentLifecycleOptions {
  readonly onAgentStart?: (context: AgentLifecycleContext) => void | Promise<void>;
  readonly onAgentEnd?: (context: AgentLifecycleContext, outcome: AgentLifecycleOutcome) => void | Promise<void>;
  readonly onHandoff?: (context: AgentLifecycleContext, handoff: AgentHandoffEvent) => void | Promise<void>;
}

type LifecycleHook = (...args: readonly unknown[]) => void | Promise<void>;
type HookName = "onAgentStart" | "onAgentEnd" | "onHandoff";

/** The hooks of one `app.run`, bound to the run's options and trace. */
export interface AgentLifecycleRun {
  /** Runs one hop: `onAgentStart`, the hop itself, `onAgentEnd`. A throw of the hop reaches the caller unchanged. */
  hop(agentId: AgentId, chain: readonly AgentId[], hop: number, run: () => Promise<RunOutput>): Promise<RunOutput>;
  /** `onHandoff` for an accepted route. */
  handoff(from: AgentId, to: AgentId, chain: readonly AgentId[], hop: number, runId: string): Promise<void>;
}

/** The lifecycle hooks `options` sets (read as own fields), or an inert run when it sets none. */
export function agentLifecycleRun(options: object | undefined, trace: TraceSink): AgentLifecycleRun {
  const read = (name: HookName): LifecycleHook | undefined => {
    const hook: unknown = options === undefined ? undefined : ownField(options as Record<string, unknown>, name);
    return typeof hook === "function" ? hook as LifecycleHook : undefined;
  };
  const onAgentStart = read("onAgentStart");
  const onAgentEnd = read("onAgentEnd");
  const onHandoff = read("onHandoff");
  const failures: { readonly hook: HookName; readonly agentId: AgentId; readonly hop: number; readonly errorName: string }[] = [];
  const context = (agentId: AgentId, chain: readonly AgentId[], hop: number, runId?: string): AgentLifecycleContext =>
    Object.freeze({ agentId, hop, chain: Object.freeze([...chain]), ...(runId === undefined ? {} : { runId }) });
  const call = async (hook: HookName, fn: LifecycleHook | undefined, agentId: AgentId, hop: number, args: readonly unknown[]): Promise<void> => {
    if (fn === undefined) return;
    try {
      await fn(...args);
    } catch (error) {
      failures.push({ hook, agentId, hop, errorName: hookErrorName(error) });
    }
  };
  const flush = async (output: RunOutput): Promise<void> => {
    for (const failure of failures.splice(0)) {
      try { await trace.record(traceEvent(output.traceId, output.id, "hook.failed", { ...failure })); } catch { /* an observe hook's failure row cannot fail the run */ }
    }
  };
  return {
    async hop(agentId, chain, hop, run) {
      await call("onAgentStart", onAgentStart, agentId, hop, [context(agentId, chain, hop)]);
      let output: RunOutput;
      try {
        output = await run();
      } catch (error) {
        await call("onAgentEnd", onAgentEnd, agentId, hop, [context(agentId, chain, hop), Object.freeze({ status: "error", toolCalls: 0 })]);
        throw error;
      }
      const handoff = ownField(output, "handoff");
      const target = handoff === undefined || handoff === null ? undefined : ownField(handoff, "toAgentId");
      const results = ownField(output, "toolResults");
      const outcome: AgentLifecycleOutcome = Object.freeze({
        status: handoff === undefined || handoff === null ? "completed" : "handoff",
        ...(typeof target === "string" ? { handoffTo: target } : {}),
        toolCalls: Array.isArray(results) ? results.length : 0
      });
      await call("onAgentEnd", onAgentEnd, agentId, hop, [context(agentId, chain, hop, output.id), outcome]);
      await flush(output);
      return output;
    },
    async handoff(from, to, chain, hop, runId) {
      await call("onHandoff", onHandoff, from, hop, [context(from, chain, hop, runId), Object.freeze({ from, to })]);
    }
  };
}

/** Why `app.run` left a handoff surfaced: `metadata.handoffBlocked.code` of a route control. */
export type HandoffControlRefusal = "handoff_input_filter_invalid" | "handoff_hook_failed" | "handoff_route_disabled";

type HandoffControlBlock = { readonly blocked: JsonObject };

const controlBlock = (targetId: AgentId, code: HandoffControlRefusal, reason: string): HandoffControlBlock => ({ blocked: { toAgentId: targetId, code, reason } });

/**
 * Applies a route's `inputFilter` to the transcript the route carries. Returns that transcript unchanged when the route
 * sets no filter, a snapshot of the accepted result, or the `handoffBlocked` record that refuses the route.
 */
export function filterHandoffTranscript(
  source: AgentSpec,
  targetId: AgentId,
  history: Message[]
): { readonly history: Message[]; readonly blocked?: undefined } | HandoffControlBlock {
  const policy = handoffRoutePolicy(source, targetId);
  const inputFilter = policy === undefined ? undefined : ownField(policy, "inputFilter");
  if (typeof inputFilter !== "function") return { history };
  let filtered: unknown;
  try {
    filtered = inputFilter(structuredClone(history));
  } catch {
    filtered = undefined;
  }
  if (!isFilteredTranscript(history, filtered)) {
    return controlBlock(targetId, "handoff_input_filter_invalid", `The inputFilter of the route from ${source.id} to ${targetId} did not return its transcript with entries removed or text shortened; app.run does not route it.`);
  }
  return { history: structuredClone(filtered) }; // the target gets a snapshot of what was validated
}

/** Runs a route's `onHandoff`. Returns the `handoffBlocked` record when it throws, and nothing otherwise. */
export async function runHandoffRouteHook(
  source: AgentSpec,
  targetId: AgentId,
  at: { readonly runId: string; readonly hop: number }
): Promise<HandoffControlBlock | undefined> {
  const policy = handoffRoutePolicy(source, targetId);
  const onHandoff = policy === undefined ? undefined : ownField(policy, "onHandoff");
  if (typeof onHandoff !== "function") return undefined;
  try {
    await onHandoff({ fromAgentId: source.id, toAgentId: targetId, runId: at.runId, hop: at.hop });
  } catch {
    return controlBlock(targetId, "handoff_hook_failed", `The onHandoff hook of the route from ${source.id} to ${targetId} failed; app.run does not route it.`);
  }
  return undefined;
}

/**
 * Asks the route's current `isEnabled` whether the route from `source` to `targetId` is enabled, for a handoff that was held
 * and is resumed. Returns false when it answers anything but `true` or throws (the error is not read). A route without an
 * `isEnabled` is enabled. A resume has no model turn, so the context carries `turn: 0`.
 */
export async function handoffRouteEnabledAtResume(source: AgentSpec, targetId: AgentId, at: { readonly runId: string }): Promise<boolean> {
  const policy = handoffRoutePolicy(source, targetId);
  const isEnabled = policy === undefined ? undefined : ownField(policy, "isEnabled");
  if (typeof isEnabled !== "function") return true;
  try {
    return (await isEnabled({ fromAgentId: source.id, toAgentId: targetId, runId: at.runId, turn: 0 })) === true;
  } catch {
    return false;
  }
}

/** True when the route from `source` to `targetId` sets an `onHandoff`. */
export function hasHandoffRouteHook(source: AgentSpec, targetId: AgentId): boolean {
  const policy = handoffRoutePolicy(source, targetId);
  return policy !== undefined && typeof ownField(policy, "onHandoff") === "function";
}

/** The `handoffBlocked` record of a handoff to a route whose `isEnabled` hid it on the turn that asked for it. */
export function disabledHandoffBlock(sourceId: AgentId, targetId: AgentId): JsonObject {
  return controlBlock(targetId, "handoff_route_disabled", `The route from ${sourceId} to ${targetId} was not enabled on the turn that asked for it; app.run does not route it.`).blocked;
}

/**
 * Applies a route's `inputFilter` and `onHandoff`, then the run's `onHandoff` hook, to an accepted handoff.
 * Returns the transcript the target receives, or the `handoffBlocked` record that refuses the route.
 */
export async function applyHandoffRouteControls(
  source: AgentSpec,
  targetId: AgentId,
  history: Message[],
  at: { readonly runId: string; readonly hop: number; readonly chain: readonly AgentId[] },
  lifecycle: AgentLifecycleRun
): Promise<{ readonly history: Message[]; readonly blocked?: undefined } | { readonly blocked: JsonObject }> {
  const filtered = filterHandoffTranscript(source, targetId, history);
  if (filtered.blocked !== undefined) return filtered;
  const hookBlock = await runHandoffRouteHook(source, targetId, at);
  if (hookBlock !== undefined) return hookBlock;
  await lifecycle.handoff(source.id, targetId, at.chain.slice(0, -1), at.hop - 1, at.runId);
  return { history: filtered.history };
}

/**
 * True when `filtered` is `original` with entries removed and entry text shortened, in the original order: every
 * entry matches a distinct later original entry that has the same fields apart from its text, whose text it equals
 * or shortens (string text only; any other content must be unchanged).
 */
export function isFilteredTranscript(original: readonly Message[], filtered: unknown): filtered is Message[] {
  if (!Array.isArray(filtered) || filtered.length > original.length) return false;
  let from = 0;
  for (const entry of filtered as unknown[]) {
    if (entry === null || typeof entry !== "object") return false;
    while (from < original.length && !isSameOrShorter(original[from]!, entry as Message)) from += 1;
    if (from === original.length) return false;
    from += 1;
  }
  return true;
}

function isSameOrShorter(original: Message, candidate: Message): boolean {
  const { content: originalContent, ...originalRest } = original;
  const { content: candidateContent, ...candidateRest } = candidate;
  if (!isDeepStrictEqual(originalRest, candidateRest)) return false;
  if (typeof originalContent === "string" && typeof candidateContent === "string") return candidateContent.length <= originalContent.length;
  return isDeepStrictEqual(originalContent, candidateContent);
}
