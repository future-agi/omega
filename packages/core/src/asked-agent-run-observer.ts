import { AsyncLocalStorage } from "node:async_hooks";
import { ownField } from "./own-fields.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import type { AgentSpec, JsonObject, RunInput, RunOutput } from "./types.js";

/** An admitted app ask as its asked agent starts: the sending call, the asking run and agent, and the asked run's own ids. */
export interface AskedAgentRunStart {
  readonly askId: string;
  readonly callId: string;
  /** The original tool request, without the context or instructions appended to the asked agent’s input. */
  readonly question?: string;
  readonly caller: { readonly runId: string; readonly agentId: string; readonly agentName: string };
  /** The direct caller's run if it is itself an observed asked agent. */
  readonly askedCallerRunId?: string;
  readonly runId: string;
  readonly traceId: string;
  readonly startedAt: string;
  readonly agent: AgentSpec;
  readonly input: RunInput;
}

type AskedAgentRunHooks = Pick<OmegaRuntimeRunOptions,
  "onModelStreamEvent" | "onModelResponse" | "onModelFailure" | "onToolPlan" | "onToolExecutionStarted" | "onToolExecutionSettled" | "onTurnCommitted">;

export interface AskedAgentRunObservation {
  readonly hooks?: AskedAgentRunHooks;
  finish(status: "succeeded" | "failed" | "cancelled", output?: RunOutput): Promise<void> | void;
}

/** A server's observation of an admitted app ask, separate from the caller's model and tool events. */
export type AskedAgentRunObserver = (run: AskedAgentRunStart) => Promise<AskedAgentRunObservation | undefined> | AskedAgentRunObservation | undefined;

const observers = new AsyncLocalStorage<AskedAgentRunObserver>();
interface AskedInvocation {
  readonly observer: AskedAgentRunObserver;
  readonly askId: string;
  readonly callId: string;
  readonly caller: AskedAgentRunStart["caller"];
  readonly question: string;
  readonly askedCallerRunId?: string;
  readonly targetId: string;
  runId?: string;
  observation?: AskedAgentRunObservation;
}
const invocations = new AsyncLocalStorage<AskedInvocation>();

/** Observe only app asks dispatched in this execution scope. Child runs can finish after this scope's body returns. */
export function withAskedAgentRunObserver<T>(observer: AskedAgentRunObserver, body: () => T): T {
  return observers.run(observer, body);
}

/** Run the actual app invocation with an observation slot for its runtime's own identity. */
export async function observeAskedAgentInvocation(
  askId: string, callId: string | undefined, caller: AskedAgentRunStart["caller"], targetId: string, question: string,
  signal: AbortSignal, body: () => Promise<RunOutput>, stoppedEarly: (result: RunOutput) => boolean
): Promise<RunOutput> {
  const observer = observers.getStore();
  if (observer === undefined || callId === undefined) return body();
  const prior = invocations.getStore();
  const scope: AskedInvocation = { observer, askId, callId, caller, targetId, question,
    ...(prior?.runId === caller.runId ? { askedCallerRunId: caller.runId } : {}) };
  const finish = async (status: "succeeded" | "failed" | "cancelled", output?: RunOutput) => {
    try { await scope.observation?.finish(status, output); } catch { /* evidence cannot change the ask's outcome */ }
  };
  try {
    const output = await invocations.run(scope, body);
    await finish(stoppedEarly(output) ? "failed" : "succeeded", output);
    return output;
  } catch (error) {
    await finish(signal.aborted ? "cancelled" : "failed");
    throw error;
  }
}

/** Bind a dispatched ask to the runtime invocation bearing the app's private ask stamp. */
export function bindAskedAgentRun(
  agent: AgentSpec, input: RunInput, runId: string, traceId: string, startedAt: number
): Promise<AskedAgentRunHooks | undefined> | undefined {
  const scope = invocations.getStore();
  if (scope === undefined || scope.runId !== undefined || scope.targetId !== agent.id) return undefined;
  const stamp = ownField(ownField(input, "metadata"), "askedBy") as JsonObject | undefined;
  if (ownField(stamp, "askId") !== scope.askId) return undefined;
  scope.runId = runId;
  const { askId, callId, caller, askedCallerRunId, question } = scope;
  return (async () => { try {
    const observation = await scope.observer({ askId, callId, caller, question, ...(askedCallerRunId === undefined ? {} : { askedCallerRunId }),
      runId, traceId, startedAt: new Date(startedAt).toISOString(), agent, input });
    if (observation !== undefined) scope.observation = observation;
    return observation?.hooks;
  } catch { return undefined; } })();
}
