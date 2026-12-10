// The agent runs a tool step started (an Omega-only view): one concern. A tool's code can run agents itself
// (`app.run("planner")`, then `app.run("reviewer")`: a team written as one tool step). The runtime records each
// such run's start and end (`run.started`, `run.finished`, `run.failed`) in the app's trace only; while a Studio run
// executes, each one started inside a tool step reaches the run's durable log as a Studio event of kind
// `studio.agent_run` (in the `events` and `debug` stream modes): one when it starts, one when it ends, with the
// agent's id and name and the tool step's node. Runs an ask started are not among them (Studio records those as
// asked runs). `foldStudioAgentRuns` keeps one entry per run, its latest record.
//
// Browser-safe: no Node or `@omega/core` imports.

import { isJsonObject } from "./json.js";

/** The protocol tag every `studio.agent_run` record carries. */
export const STUDIO_AGENT_RUNS_PROTOCOL = "studio-agent-runs/1" as const;
/** The kind of the Studio event an agent run's start or end is stored as (its `metadata` is the `StudioAgentRun`). */
export const STUDIO_AGENT_RUN_EVENT_KIND = "studio.agent_run";

/** `running` from its start; `succeeded` or `failed` as the runtime recorded its end. */
export type StudioAgentRunStatus = "running" | "succeeded" | "failed";

/** One agent run a tool step started, as the runtime recorded it at its start or its end. */
export interface StudioAgentRun {
  readonly protocol: typeof STUDIO_AGENT_RUNS_PROTOCOL;
  /** The agent run's own id (the runtime's). */
  readonly runId: string;
  readonly agentId: string;
  /** The name the agent's spec declares; null when it declares none. */
  readonly agentName: string | null;
  /** The tool step that started it. */
  readonly nodeId: string;
  readonly status: StudioAgentRunStatus;
  readonly startedAt: string;
  /** When its end was recorded; null while it runs. */
  readonly endedAt: string | null;
}

const STATUSES: ReadonlySet<unknown> = new Set(["running", "succeeded", "failed"]);

/** The agent run an `events` mode frame carries, validated; undefined for any other frame or a malformed one. */
export function studioAgentRunOfFrame(frame: { readonly mode: string; readonly data: unknown }): StudioAgentRun | undefined {
  if (frame.mode !== "events" || !isJsonObject(frame.data) || frame.data.kind !== STUDIO_AGENT_RUN_EVENT_KIND) return undefined;
  return parseStudioAgentRun(frame.data.metadata);
}

/** One agent run record (a `studio.agent_run` event's metadata), validated field by field; undefined when malformed. */
export function parseStudioAgentRun(value: unknown): StudioAgentRun | undefined {
  if (!isJsonObject(value) || value.protocol !== STUDIO_AGENT_RUNS_PROTOCOL) return undefined;
  const { runId, agentId, agentName, nodeId, status, startedAt, endedAt } = Object.assign(Object.create(null) as Record<string, unknown>, value);
  if (!text(runId) || !text(agentId) || !text(nodeId) || !text(startedAt) || !STATUSES.has(status)) return undefined;
  if (!(agentName === null || text(agentName)) || !(endedAt === null || text(endedAt))) return undefined;
  return { protocol: STUDIO_AGENT_RUNS_PROTOCOL, runId, agentId, agentName, nodeId, status: status as StudioAgentRunStatus, startedAt, endedAt };
}

/**
 * One entry per agent run, in the order the runs were first seen (the order they started), each its latest record; a
 * start read after the run's end does not reopen it, so a replayed stream folds the same.
 */
export function foldStudioAgentRuns(runs: Iterable<StudioAgentRun>): readonly StudioAgentRun[] {
  const byRun = new Map<string, StudioAgentRun>();
  for (const run of runs) {
    const seen = byRun.get(run.runId);
    if (seen !== undefined && seen.status !== "running" && run.status === "running") continue;
    byRun.set(run.runId, run);
  }
  return [...byRun.values()];
}

const text = (value: unknown): value is string => typeof value === "string" && value !== "";
