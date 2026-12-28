// A run's totals as the page reads them: one concern. The numbers a turn's run line and step rows show come from the
// server's `GET /studio/v1/runs/{runId}/totals` (lane L3, STUDIO-10X §6.4 and calm rule 16): every number is derived
// there from what Studio recorded for the run (its events and its waits for a person), so the run line is the sum of
// its step rows by construction and the same run always gives the same numbers. The page never works a duration out
// of a step's timestamps (an agent step that asked a person spans the person's wait) and never estimates tokens.
//
// The shape is mirrored here (only the fields the page reads) so this lane builds on a server that does not serve
// totals yet; `info.capabilities` names `run-totals` when the server does. Without it the page shows no numbers at all
// (calm rule 5: a missing capability removes the thing, never a greyed one). A step's row is matched to the execution the
// run's record shows (`shownSteps`), never to an attempt a stop cut short. Nothing here imports Node or core.

import type { StudioClient, StudioThreadTotals } from "@omega/studio-protocol/client";

/** `info.capabilities` carries it when the server serves run totals. */
export const RUN_TOTALS_CAPABILITY = "run-totals";

/** `info.capabilities` carries it when the server serves a conversation's totals (its runs' totals added up). */
export const THREAD_TOTALS_CAPABILITY = "thread-totals";

/** A conversation's totals as the server adds them up; the page reads them only when the capability is advertised. */
export type ThreadTotals = StudioThreadTotals;

/** Tokens summed over the calls that reported them (thinking apart from the answer's own tokens). */
export interface TurnTokenTotals {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly total: number;
  readonly reportedCalls: number;
}

/** Why a model's calls carry no cost. */
export type TurnUnpricedReason = "no-price" | "no-usage";

export interface TurnCostTotals {
  /** USD over the priced calls; null when no call is priced. */
  readonly usd: number | null;
  readonly pricedCalls: number;
  readonly unpriced: ReadonlyArray<{ readonly model: string; readonly calls: number; readonly reason: TurnUnpricedReason; readonly pricedNow: boolean }>;
}

/** One execution of a step: a step that ran twice has two rows. */
export interface TurnStepTotals {
  readonly nodeId: string;
  readonly occurrence: number;
  readonly status: "running" | "succeeded" | "failed" | "waiting" | "interrupted";
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  /** Its own time, with no person's time in it; null when it has no start. */
  readonly agentMs: number | null;
  readonly humanWaitMs: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly tokens: TurnTokenTotals;
  readonly cost: TurnCostTotals;
}

/** What agents used that the run asked, in runs of their own: in no other number of the run. */
export interface TurnAskedTotals {
  readonly runs: number;
  readonly modelCalls: number;
  readonly tokens: TurnTokenTotals;
  readonly cost: TurnCostTotals;
}

/** A run's totals: wall time split into agent time, time a person took and idle time, which add up exactly. */
export interface TurnTotals {
  readonly runId: string;
  readonly status: string;
  /** The run runs or waits: its time still grows. */
  readonly live: boolean;
  readonly wallMs: number;
  readonly agentMs: number;
  readonly humanWaitMs: number;
  readonly idleMs: number;
  readonly waits: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  /** The models its calls used, in the order first used. */
  readonly models: readonly string[];
  readonly tokens: TurnTokenTotals;
  readonly cost: TurnCostTotals;
  /** Absent when the run asked no agent, and from an older server. */
  readonly asked?: TurnAskedTotals;
  /** In the order the steps began; their calls, tokens and cost add up to the run's. */
  readonly steps: readonly TurnStepTotals[];
}

/** Whether the server serves run totals (its capabilities, read from GET info). */
export function servesRunTotals(capabilities: readonly string[] | undefined): boolean {
  return capabilities?.includes(RUN_TOTALS_CAPABILITY) === true;
}

/** Whether the server serves a conversation's totals. */
export function servesThreadTotals(capabilities: readonly string[] | undefined): boolean {
  return capabilities?.includes(THREAD_TOTALS_CAPABILITY) === true;
}

export function readThreadTotals(api: Pick<StudioClient, "send">, threadId: string): Promise<ThreadTotals> {
  return api.send<ThreadTotals>("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/totals`);
}

export function readRunTotals(api: Pick<StudioClient, "send">, runId: string): Promise<TurnTotals> {
  return api.send<TurnTotals>("GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`);
}

/** What `shownSteps` reads of a step's totals (the server's rows and this file's mirror both have it). */
export interface CountedStep {
  readonly nodeId: string;
  readonly occurrence: number;
  readonly endedAt: string | null;
  readonly status?: string;
  readonly agentMs?: number | null;
}

/**
 * A run's step executions as the story and the map count them. An attempt that never recorded an end and that a later
 * attempt of the same node replaced is left out: omega dev or the worker stopped under it (or your code reloaded), and
 * Continue ran the node again. The run's record keeps no such attempt (its steps are the attempts that ended, a wait
 * included), so counting it here put every later execution one place off: the record's first step2 was read against
 * the dead attempt's 0 ms. Its figures are no step's either: while the run is live the server still counts its time up
 * to now. The others keep their order and are numbered again from 1 per node; an attempt that waited for a person
 * ended (its wait is its end) and is counted, as the record counts it. An attempt cut short and not run again yet
 * (Interrupted) is counted with no time: it never recorded an end, so how long it ran is not known (the server's
 * figure stops at its last event, often its start), and neither the story's row nor the map's card says "0.0 s".
 */
export function shownSteps<S extends CountedStep>(steps: readonly S[]): S[] {
  const counts = new Map<string, number>();
  return steps
    .filter((step, index) => step.endedAt !== null || !steps.slice(index + 1).some((later) => later.nodeId === step.nodeId))
    .map((step) => {
      const occurrence = (counts.get(step.nodeId) ?? 0) + 1;
      counts.set(step.nodeId, occurrence);
      const unknown = step.endedAt === null && step.status === "interrupted" && step.agentMs !== null && step.agentMs !== undefined;
      return occurrence === step.occurrence && !unknown ? step : { ...step, occurrence, ...(unknown ? { agentMs: null } : {}) };
    });
}

/** The totals with their steps as `shownSteps` counts them (the map's cards read these, as the story's rows do). */
export function shownTotals<T extends { readonly steps: readonly CountedStep[] }>(totals: T): T {
  const steps = shownSteps(totals.steps);
  return steps.length === totals.steps.length && steps.every((step, index) => step === totals.steps[index]) ? totals : { ...totals, steps };
}

/** The step row of `nodeId`'s `occurrence`-th execution as the story counts them (`shownSteps`), if the totals have one. */
export function stepTotals(totals: TurnTotals | undefined, nodeId: string, occurrence: number): TurnStepTotals | undefined {
  return totals === undefined ? undefined : shownSteps(totals.steps).find((step) => step.nodeId === nodeId && step.occurrence === occurrence);
}
