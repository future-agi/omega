// A run's totals, the numbers its run line shows: one concern. Every number is derived from what Studio recorded for
// the run (its events and its waits for a person), never typed or estimated, so the same run always gives the same
// totals and every total is the sum of its parts.
//
// Time. `wallMs` runs from the run's first recorded event to its last (to now while it runs or waits). Time a person
// took (each wait for a decision, an answer, an approved tool call or a pause point, from when the run began waiting
// to when it was decided) is `humanWaitMs`, never agent time. `idleMs` is time no attempt ran and nobody was asked:
// omega dev stopped before a Continue, or a decided run starting again. `agentMs` is the rest, wall-clock: steps that
// ran side by side are not added up. So `wallMs` = `agentMs` + `humanWaitMs` + `idleMs`, exactly.
//
// Calls, tokens and cost. Model calls, the tokens they reported (thinking named apart from the answer's tokens, so
// input + output + reasoning = total) and what they cost add up over the steps exactly:
// each call belongs to the one step row that made it (a call made inside a child workflow to the step that ran the
// child; never a row made up for it), and money is summed in whole picodollars. A call without a price, or that
// reported no token counts, is not priced; `cost.unpriced` says which models and why, and the run's cost covers the
// priced calls only. Nothing here imports Node or core.

import type { StudioClient } from "./client/client.js";
import type { StudioJsonSchema } from "./conformance/json-schema.js";
import type { StudioOperation, StudioOperationResponse } from "./conformance/openapi.js";
import type { StudioRunStatus } from "./run.js";

/** `info.capabilities` carries it when this server serves run totals. */
export const STUDIO_RUN_TOTALS_CAPABILITY = "run-totals";

/** `info.capabilities` carries it when this server serves a thread's totals (`GET /studio/v1/threads/{threadId}/totals`). */
export const STUDIO_THREAD_TOTALS_CAPABILITY = "thread-totals";
/** The most runs a thread's totals add up: the newest ones; `StudioThreadTotals.truncated` says older ones were left out. */
export const STUDIO_THREAD_TOTALS_MAX_RUNS = 500;

/**
 * Token counts summed over the calls that reported them. `reasoning` is the thinking tokens the calls named (Gemini's
 * thoughts): generated, billed at the output rate, and not inside `output`. When every call reported its parts,
 * `input + output + reasoning === total`, so the cost is worked out from the counts shown.
 */
export interface StudioTokenTotals {
  readonly input: number;
  /** The answers' tokens; thinking is `reasoning`. */
  readonly output: number;
  readonly reasoning: number;
  readonly total: number;
  /** How many calls reported counts; a call that reported none adds nothing. */
  readonly reportedCalls: number;
}

/** Why a model's calls have no cost: Studio had no price for it when they were recorded, or they reported no token counts. */
export type StudioUnpricedReason = "no-price" | "no-usage";

/** Sum of recorded priced-call costs, with counts and reasons for calls left unpriced. */
export interface StudioCostTotals {
  /** USD over the priced calls; null when no call is priced. */
  readonly usd: number | null;
  readonly pricedCalls: number;
  readonly unpriced: ReadonlyArray<{
    readonly model: string;
    readonly calls: number;
    readonly reason: StudioUnpricedReason;
    /** The price table has a price for this model now (it applies to calls recorded from now on). */
    readonly pricedNow: boolean;
  }>;
}

/** How one execution of a step stands, from its events. `interrupted`: it never recorded an end and the run is not running. */
export type StudioStepTotalsStatus = "running" | "succeeded" | "failed" | "waiting" | "interrupted";

/** One execution of a step: a step that ran twice (a loop, a retry, a decision) has two rows. */
export interface StudioStepTotals {
  readonly nodeId: string;
  /** 1 for the step's first execution in this run, 2 for its second, and so on. */
  readonly occurrence: number;
  readonly status: StudioStepTotalsStatus;
  /** Null for calls Studio recorded under a node whose start it never saw (a nested step). */
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  /** Its time with no person's time in it; null when it has no start. */
  readonly agentMs: number | null;
  readonly humanWaitMs: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly tokens: StudioTokenTotals;
  readonly cost: StudioCostTotals;
}

/** The calls made with one model and their recorded tokens and cost. */
export interface StudioModelTotals {
  readonly model: string;
  readonly calls: number;
  readonly tokens: StudioTokenTotals;
  readonly cost: StudioCostTotals;
}

/** What the agents that a run asked (`ask_agent`), and the ones that those asked, used in runs of their own: in no other number of the run. */
export interface StudioAskedTotals {
  readonly runs: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly byModel: readonly StudioModelTotals[];
  readonly tokens: StudioTokenTotals;
  readonly cost: StudioCostTotals;
}

/** `GET /studio/v1/runs/{runId}/totals`: the run line's numbers and the step rows they add up from. */
export interface StudioRunTotals {
  readonly runId: string;
  /** The run's status as every view shows it (`waiting` while a tool call waits for a person). */
  readonly status: StudioRunStatus;
  /** True while the run runs or waits: its time still grows. */
  readonly live: boolean;
  readonly startedAt: string | null;
  /** The last recorded event's time; null while live. */
  readonly endedAt: string | null;
  readonly wallMs: number;
  readonly agentMs: number;
  readonly humanWaitMs: number;
  readonly idleMs: number;
  /** How many times the run waited for a person. */
  readonly waits: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  /** The models its calls used, in the order first used. */
  readonly models: readonly string[];
  /** One row per model in `models` order, summing to the run's calls, tokens and cost. Older servers omit this field. */
  readonly byModel?: readonly StudioModelTotals[];
  readonly tokens: StudioTokenTotals;
  readonly cost: StudioCostTotals;
  /** Absent when the run asked no agent, and from an older server. */
  readonly asked?: StudioAskedTotals;
  /** In the order the steps began; calls, tokens and cost of the rows add up to the run's. */
  readonly steps: readonly StudioStepTotals[];
}

/**
 * `GET /studio/v1/threads/{threadId}/totals`: a conversation's numbers, each the sum of its runs' own totals
 * (`StudioRunTotals`). Cost is summed in whole picodollars; calls left unpriced carry their model and reason as a run's do.
 * Only the newest `STUDIO_THREAD_TOTALS_MAX_RUNS` runs are read, and a run still running or waiting is left out of every sum.
 */
export interface StudioThreadTotals {
  readonly threadId: string;
  /** The runs added up: finished runs among the newest ones read. */
  readonly turns: number;
  /** True when the thread has more runs than were read: the oldest were left out. */
  readonly truncated: boolean;
  /** How many of the runs read are still running or waiting and so are left out of every number. */
  readonly running: number;
  readonly wallMs: number;
  readonly agentMs: number;
  readonly humanWaitMs: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly tokens: StudioTokenTotals;
  readonly cost: StudioCostTotals;
  /** The sum of its runs' `asked`; absent when none of them asked an agent. */
  readonly asked?: StudioAskedTotals;
}

const count: StudioJsonSchema = { type: "integer", minimum: 0 };
const ms: StudioJsonSchema = { type: "number", minimum: 0 };
const nullableText: StudioJsonSchema = { type: ["string", "null"] };
const ref = (name: string): StudioJsonSchema => ({ $ref: `#/components/schemas/${name}` });
const strict = (properties: Record<string, StudioJsonSchema>, optional: readonly string[] = []): StudioJsonSchema =>
  ({ type: "object", additionalProperties: false, required: Object.keys(properties).filter(key => !optional.includes(key)), properties });

/** JSON Schemas of the totals shapes, merged into the OpenAPI components. */
export const STUDIO_RUN_TOTALS_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioTokenTotals: strict({ input: count, output: count, reasoning: count, total: count, reportedCalls: count }),
  StudioCostTotals: strict({
    usd: { type: ["number", "null"], minimum: 0 }, pricedCalls: count,
    unpriced: {
      type: "array",
      items: strict({ model: { type: "string" }, calls: count, reason: { enum: ["no-price", "no-usage"] }, pricedNow: { type: "boolean" } })
    }
  }),
  StudioStepTotals: strict({
    nodeId: { type: "string", minLength: 1 }, occurrence: { type: "integer", minimum: 1 },
    status: { enum: ["running", "succeeded", "failed", "waiting", "interrupted"] }, startedAt: nullableText, endedAt: nullableText,
    agentMs: { type: ["number", "null"], minimum: 0 }, humanWaitMs: ms, modelCalls: count, toolCalls: count,
    tokens: ref("StudioTokenTotals"), cost: ref("StudioCostTotals")
  }),
  StudioModelTotals: strict({ model: { type: "string" }, calls: count, tokens: ref("StudioTokenTotals"), cost: ref("StudioCostTotals") }),
  StudioAskedTotals: strict({
    runs: count, modelCalls: count, toolCalls: count, byModel: { type: "array", items: ref("StudioModelTotals") }, tokens: ref("StudioTokenTotals"), cost: ref("StudioCostTotals")
  }),
  StudioRunTotals: strict({
    runId: { type: "string", minLength: 1 }, status: { type: "string", minLength: 1 }, live: { type: "boolean" }, startedAt: nullableText,
    endedAt: nullableText, wallMs: ms, agentMs: ms, humanWaitMs: ms, idleMs: ms, waits: count, modelCalls: count, toolCalls: count,
    models: { type: "array", items: { type: "string" } }, byModel: { type: "array", items: ref("StudioModelTotals") },
    tokens: ref("StudioTokenTotals"), cost: ref("StudioCostTotals"), asked: ref("StudioAskedTotals"),
    steps: { type: "array", items: ref("StudioStepTotals") }
  }, ["byModel", "asked"]),
  StudioThreadTotals: strict({
    threadId: { type: "string", minLength: 1 }, turns: count, truncated: { type: "boolean" }, running: count, wallMs: ms, agentMs: ms, humanWaitMs: ms, modelCalls: count, toolCalls: count,
    tokens: ref("StudioTokenTotals"), cost: ref("StudioCostTotals"), asked: ref("StudioAskedTotals")
  }, ["asked"])
};

const failure = (description: string): StudioOperationResponse => ({ description, body: "StudioErrorBody" });

/** The run totals operation in the OpenAPI table. */
export const STUDIO_RUN_TOTALS_OPERATIONS: readonly StudioOperation[] = [
  {
    operationId: "getRunTotals", method: "get", path: "/studio/v1/runs/{runId}/totals", tag: "Runs",
    parameters: [{ name: "runId", in: "path", description: "The run id.", schema: { type: "string", minLength: 1 } }],
    summary: "The run line's numbers, derived from what Studio recorded: wall time split into agent time, time a person took and " +
      "idle time (they add up exactly); model and tool calls; tokens reported; cost over the priced calls, with the models " +
      "left unpriced and why; and the step rows they add up from. What agents that the run asked used in runs of their own is in `asked` alone.",
    responses: {
      200: { description: "The run's totals.", body: "StudioRunTotals" },
      401: failure("No valid token: open Studio from the link omega dev printed."),
      403: failure("The Host or Origin is not this local server or an allowed origin."), 404: failure("No run has this id.")
    }
  },
  {
    operationId: "getThreadTotals", method: "get", path: "/studio/v1/threads/{threadId}/totals", tag: "Threads",
    parameters: [{ name: "threadId", in: "path", description: "The thread id.", schema: { type: "string", minLength: 1 } }],
    summary: "A conversation's numbers: the sum of its runs' totals (turns, wall, agent and person time, model and tool calls, " +
      "tokens reported, and cost over the priced calls with the models left unpriced and why). Only the newest 500 runs are read " +
      "(`truncated` is true when older ones were left out); a run still running or waiting is left out of every sum and counted in `running`.",
    responses: {
      200: { description: "The thread's totals.", body: "StudioThreadTotals" },
      401: failure("No valid token: open Studio from the link omega dev printed."),
      403: failure("The Host or Origin is not this local server or an allowed origin."), 404: failure("No thread has this id.")
    }
  }
];

/** Read a run's recorded timing, call, token and priced-cost totals with their per-step breakdown. */
export function getRunTotals(api: Pick<StudioClient, "send">, runId: string): Promise<StudioRunTotals> {
  return api.send("GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`);
}

/** Read a conversation's totals: its runs' totals added up. */
export function getThreadTotals(api: Pick<StudioClient, "send">, threadId: string): Promise<StudioThreadTotals> {
  return api.send("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/totals`);
}
