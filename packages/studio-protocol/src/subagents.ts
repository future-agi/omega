// A run's subagents: one concern, the shapes and the fold. While a run executes, each `subagent.*` trace event its
// code records (a session started, ended or refused by a cap: core's `SubagentSupervisor`, `CommandSubagentRunner`
// and spawn tools, given the app's trace sink) reaches the run's durable log as a Studio event of kind
// `studio.subagent`: the task (cut to 200 characters), the profile, the times, the exit code and, for a refusal, its
// code and message; no command, arguments, working directory, env or stdin. A spawn the supervisor or runner started
// directly keeps a short stdout preview from its terminal event (`outputPreview`); a spawn a tool started records
// value-free trace events, so Studio keeps no output for it.
// `studioSubagentTree` folds those events into the tree `GET /studio/v1/runs/{runId}/trace-tree` answers as
// `subagents`: one node per session, a session's own spawns under it by parent session id, roots and children in the
// order they began.
//
// Browser-safe: no Node or `@omega/core` imports.

import type { StudioJsonSchema } from "./conformance/json-schema.js";

/** The kind of the Studio event one subagent trace event is stored as (its `metadata` is a `StudioSubagentEvent`). */
export const STUDIO_SUBAGENT_EVENT_KIND = "studio.subagent";
/** How many characters of a subagent's task a node keeps. */
export const STUDIO_SUBAGENT_TASK_CHARS = 200;
/** How many characters of a subagent's stdout preview a node keeps. */
export const STUDIO_SUBAGENT_OUTPUT_CHARS = 500;

/** What one subagent trace event said: it started, ended one way, or was refused. */
export type StudioSubagentPhase = "started" | "finished" | "failed" | "timed_out" | "cancelled" | "refused";
/** Every phase a `studio.subagent` event can say. */
export const STUDIO_SUBAGENT_PHASES: readonly StudioSubagentPhase[] = ["started", "finished", "failed", "timed_out", "cancelled", "refused"];

/**
 * How a subagent stands. `running`: started, no end yet, the run is live; `interrupted`: started, and no end was
 * recorded (it stopped under the run, or it outlived the run: an end recorded after the run's attempt is over does not
 * reach the durable log, but `omega dev` keeps it in memory and the trace tree reads it as `finished`, `failed`,
 * `timed_out` or `cancelled`; after a restart of the server such a child reads `interrupted`); `refused`: a cap (depth or concurrency) stopped it before it started.
 */
export type StudioSubagentStatus = "running" | "finished" | "failed" | "timed_out" | "cancelled" | "refused" | "interrupted";
/** Every status a subagent node can have. */
export const STUDIO_SUBAGENT_STATUSES: readonly StudioSubagentStatus[] = ["running", "finished", "failed", "timed_out", "cancelled", "refused", "interrupted"];

/** The metadata of one `studio.subagent` event. */
export interface StudioSubagentEvent {
  readonly phase: StudioSubagentPhase;
  /** The supervisor session (or the refused spawn's session); null for a run the spawn tool started without a supervisor. */
  readonly sessionId: string | null;
  /** The runner's run of the session (a terminal event names only this); null for a refusal. */
  readonly subagentRunId: string | null;
  /** The subagent session that made this spawn, when a subagent made it. */
  readonly parentSessionId: string | null;
  readonly task: string | null;
  readonly profileName: string | null;
  readonly runtime: string | null;
  /** When the trace event was recorded. */
  readonly at: string;
  readonly durationMs: number | null;
  readonly exitCode: number | null;
  /** A refusal's code (`subagent_depth_limit`, `subagent_concurrency_limit`). */
  readonly code: string | null;
  /** A refusal's plain sentence: what happened and how to change the limit. */
  readonly message: string | null;
  /** The child's own Omega run, when its metadata names one (`childRunId`). */
  readonly childRunId: string | null;
  /**
   * A terminal event's kind of trace data: true when it is value-free (a spawn a tool started: `program` and `argCount`,
   * no `command`), false when it names its command. Absent on start and refusal events and in logs written before it.
   */
  readonly valueFree?: boolean;
  /** A terminal event's stdout preview, cut to `STUDIO_SUBAGENT_OUTPUT_CHARS`; only when not value-free, else null or absent. */
  readonly outputPreview?: string | null;
}

/** One subagent session of a run, its own spawns under it. */
export interface StudioSubagent {
  /** The session id, or the runner's run id for a run with no session. */
  readonly id: string;
  readonly sessionId: string | null;
  readonly parentSessionId: string | null;
  /** The task, cut to `STUDIO_SUBAGENT_TASK_CHARS`. */
  readonly task: string | null;
  readonly profileName: string | null;
  readonly runtime: string | null;
  readonly status: StudioSubagentStatus;
  /** Null for a refused spawn: it did not start. */
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly durationMs: number | null;
  readonly exitCode: number | null;
  readonly code: string | null;
  readonly message: string | null;
  /** The child's Omega run, which opens in its own run view. */
  readonly childRunId: string | null;
  /** What the subagent wrote to stdout, cut to `STUDIO_SUBAGENT_OUTPUT_CHARS`; null where the trace holds none. */
  readonly outputPreview: string | null;
  /** Whether the trace holds an output preview for this spawn: false for a spawn a tool started (value-free). */
  readonly outputRecorded: boolean;
  /** A tool started this spawn: its trace events are value-free, so no output is recorded. */
  readonly startedByTool: boolean;
  readonly children: readonly StudioSubagent[];
}

interface Building {
  id: string;
  sessionId: string | null;
  parentSessionId: string | null;
  task: string | null;
  profileName: string | null;
  runtime: string | null;
  status: StudioSubagentStatus;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  exitCode: number | null;
  code: string | null;
  message: string | null;
  childRunId: string | null;
  outputPreview: string | null;
  outputRecorded: boolean;
  startedByTool: boolean;
  readonly children: Building[];
}

const cut = (text: string | null): string | null => (text === null ? null : text.slice(0, STUDIO_SUBAGENT_TASK_CHARS));

/**
 * The tree of a run's subagents from its `studio.subagent` events in log order. `live`: the run still runs or waits,
 * so a session with no end is `running` (else `interrupted`). A session whose parent is not among them is a root.
 */
export function studioSubagentTree(events: readonly StudioSubagentEvent[], live: boolean): StudioSubagent[] {
  const nodes: Building[] = [];
  const byId = new Map<string, Building>();
  const byRun = new Map<string, Building>();
  for (const event of events) {
    if (event.phase === "started" || event.phase === "refused") {
      // A session id seen already (a spawn whose metadata repeats one) keys the node by its own run id instead.
      const named = event.sessionId !== null && !byId.has(event.sessionId) ? event.sessionId : null;
      const id = named ?? (event.subagentRunId !== null && !byId.has(event.subagentRunId) ? event.subagentRunId : null);
      if (id === null) continue;
      const refused = event.phase === "refused";
      const node: Building = {
        id, sessionId: named, parentSessionId: event.parentSessionId, task: cut(event.task), profileName: event.profileName,
        runtime: event.runtime, status: refused ? "refused" : live ? "running" : "interrupted", startedAt: refused ? null : event.at,
        endedAt: refused ? event.at : null, durationMs: null, exitCode: null, code: event.code, message: event.message,
        childRunId: event.childRunId, outputPreview: null, outputRecorded: false, startedByTool: false, children: []
      };
      nodes.push(node);
      byId.set(id, node);
      if (event.subagentRunId !== null) byRun.set(event.subagentRunId, node);
      continue;
    }
    let node = (event.subagentRunId === null ? undefined : byRun.get(event.subagentRunId)) ?? (event.sessionId === null ? undefined : byId.get(event.sessionId));
    if (node === undefined) {
      // An end with no start recorded (the run failed before it could start): a node of its own, with no start.
      if (event.subagentRunId === null || byId.has(event.subagentRunId)) continue;
      node = {
        id: event.subagentRunId, sessionId: null, parentSessionId: event.parentSessionId, task: cut(event.task), profileName: event.profileName,
        runtime: event.runtime, status: event.phase, startedAt: null, endedAt: null, durationMs: null, exitCode: null, code: null, message: null,
        childRunId: null, outputPreview: null, outputRecorded: false, startedByTool: false, children: []
      };
      nodes.push(node);
      byId.set(node.id, node);
      byRun.set(event.subagentRunId, node);
    }
    if (node.status === "refused") continue;
    node.status = event.phase;
    node.endedAt = event.at;
    node.durationMs = event.durationMs ?? (node.startedAt === null ? null : Math.max(0, Date.parse(event.at) - Date.parse(node.startedAt)));
    node.exitCode = event.exitCode;
    if (event.code !== null) node.code = event.code;
    if (event.childRunId !== null) node.childRunId = event.childRunId;
    const preview = event.valueFree === false && typeof event.outputPreview === "string" ? event.outputPreview : null;
    node.startedByTool = event.valueFree === true;
    node.outputRecorded = preview !== null;
    node.outputPreview = preview === null ? null : preview.slice(0, STUDIO_SUBAGENT_OUTPUT_CHARS);
  }
  const roots: Building[] = [];
  for (const node of nodes) {
    const parent = node.parentSessionId === null ? undefined : byId.get(node.parentSessionId);
    if (parent === undefined || parent === node || within(node, parent)) roots.push(node);
    else parent.children.push(node);
  }
  return roots;
}

/** Whether `candidate` sits under `node` already (a cycle in the parent links). */
function within(node: Building, candidate: Building): boolean {
  const stack = [...node.children];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (next === candidate) return true;
    stack.push(...next.children);
  }
  return false;
}

const nullableText: StudioJsonSchema = { type: ["string", "null"] };
const nullableMs: StudioJsonSchema = { type: ["number", "null"], minimum: 0 };

/** JSON Schemas of a run's subagents, merged into the OpenAPI components. */
export const STUDIO_SUBAGENT_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioSubagent: {
    type: "object", additionalProperties: false,
    required: ["id", "sessionId", "parentSessionId", "task", "profileName", "runtime", "status", "startedAt", "endedAt", "durationMs", "exitCode", "code",
      "message", "childRunId", "outputPreview", "outputRecorded", "startedByTool", "children"],
    properties: {
      id: { type: "string", minLength: 1 }, sessionId: nullableText, parentSessionId: nullableText,
      task: { type: ["string", "null"], maxLength: STUDIO_SUBAGENT_TASK_CHARS }, profileName: nullableText, runtime: nullableText,
      status: { enum: [...STUDIO_SUBAGENT_STATUSES] }, startedAt: nullableText, endedAt: nullableText, durationMs: nullableMs,
      exitCode: { type: ["integer", "null"] }, code: nullableText, message: nullableText, childRunId: nullableText,
      outputPreview: { type: ["string", "null"], maxLength: STUDIO_SUBAGENT_OUTPUT_CHARS }, outputRecorded: { type: "boolean" },
      startedByTool: { type: "boolean" },
      children: { type: "array", items: { $ref: "#/components/schemas/StudioSubagent" } }
    }
  }
};
