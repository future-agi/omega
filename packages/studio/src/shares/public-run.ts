// What a public share link shows of a run: one concern. The stored snapshot is the run's redacted trace tree; the public
// answer is that tree without the identifiers of the run, its thread and its trace. Redaction (snapshot.ts) hides secrets;
// this hides the identifiers that let a reader of the link name the owner's run, thread or trace in Studio or in logs.

import { regExpTest } from "../own-fields.js";

/** The fields of a recorded value that hold a runtime identifier when their value looks like one (`run_…`, `trace_…`). */
const ID_KEYS = new Set(["id", "runId", "childRunId", "traceId", "threadId", "sessionId", "workflowRunId", "parentRunId", "spanId", "parentSpanId"]);
const ID_VALUE = /^(?:workflow_run|run|trace|thread|session|span|parent)_[A-Za-z0-9-]+$/;
const EMBEDDED_ID = /(?:workflow_run|run|trace|thread|session)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

function strip(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => strip(item));
  if (typeof value === "string") return key === "id" || key === "callId" || key === "parentId" ? value.replace(EMBEDDED_ID, "call") : value;
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    if (typeof item === "string" && ID_KEYS.has(name) && regExpTest(ID_VALUE, item)) continue;
    out[name] = strip(item, name);
  }
  return out;
}

/**
 * A stored tree as a public share answers it: `runId` and every node's `childRunId` removed, and, inside what the run
 * recorded, each field named like an identifier (`id`, `traceId`, `threadId`, `sessionId`, `workflowRunId`, `runId`, `spanId`)
 * whose value is a runtime id (`run_…`, `trace_…`, `thread_…`, `session_…`, `workflow_run_…`). A node's own id and its
 * `callId` keep their shape with an embedded run id replaced by `call`. Anything else a person put in their input stays.
 */
export function publicRun(tree: unknown): unknown {
  if (tree === null || typeof tree !== "object" || Array.isArray(tree)) throw new Error("snapshot is not an object");
  const { runId: _runId, ...rest } = tree as Record<string, unknown>;
  const nodes = Array.isArray(rest.nodes) ? rest.nodes.map((node) => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return node;
    const { childRunId: _child, ...own } = node as Record<string, unknown>;
    return own;
  }) : rest.nodes;
  const stripped = strip({ ...rest, ...(nodes === undefined ? {} : { nodes }) }) as Record<string, unknown>;
  return stripped;
}
