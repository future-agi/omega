// The dev loop's operations in the OpenAPI table: the worker event stream, and a run's drift against the
// graph its entry declares now. Both need the token (401 without it) and refuse a foreign origin (403).

import type { StudioOperation, StudioOperationResponse } from "./openapi.js";

const error = (description: string): StudioOperationResponse => ({ description, body: "StudioErrorBody" });
const guarded = {
  401: error("No valid token: open Studio from the link omega dev printed."),
  403: error("The Host or Origin is not this local server or an allowed origin.")
};

export const STUDIO_DEV_OPERATIONS: readonly StudioOperation[] = [
  {
    operationId: "getDeploy", method: "get", path: "/studio/v1/deploy", tag: "Server", parameters: [],
    summary: "Read this server's whole-project deployment status without starting work.",
    responses: { 200: { description: "The current deployment snapshot.", body: "StudioDeploySnapshot" }, ...guarded,
      403: error("Host or Origin refused, or project deployment is unavailable on this server.") }
  },
  {
    operationId: "startDeploy", method: "post", path: "/studio/v1/deploy", tag: "Server", parameters: [], requestBody: "StudioDeployRequest",
    summary: "Explicitly deploy the saved whole project to its operator-configured target; closing the page does not cancel it.",
    responses: { 202: { description: "Deployment accepted, not yet completed; receipted and idempotent when keyed.", body: "StudioDeploySnapshot" }, ...guarded,
      400: error("A nonempty JSON body containing only an empty object is required."), 409: error("A deployment or keyed write is already running."),
      403: error("Host or Origin refused, or project deployment is unavailable on this server."), 413: error("The body exceeds 1024 bytes or the server's smaller limit.") }
  },
  {
    operationId: "getDeployToken", method: "get", path: "/studio/v1/deploy/token", tag: "Server",
    summary: "Explicit same-origin read of a newly issued deployment access token for this successful attempt. No issuance or rotation.",
    parameters: [{ name: "attempt", in: "query", description: "Required current successful attempt number.", schema: { type: "integer", minimum: 1 } },
      { name: "attemptId", in: "query", description: "Required non-secret opaque identity from the successful snapshot; never substitute the display counter.", schema: { type: "string", minLength: 1 } }],
    responses: { 200: { description: "Private token; Cache-Control: no-store, Pragma: no-cache; no validators or write receipt.", body: "StudioDeployToken" }, ...guarded,
      403: error("Dev-only: wrong origin, unavailable token, or missing/stale/unsuccessful attempt or opaque identity."),
      409: error("Under omega serve (deploy_unavailable): a running deployment cannot deploy itself, and omega serve for a project names omega deploy --local-docker; neither holds a token.") }
  },
  {
    operationId: "streamDev", method: "get", path: "/studio/v1/dev/stream", tag: "Server",
    summary: "The worker's events: `studio.worker.reloading` when a project file changes, `studio.worker.reloaded` once a new " +
      "worker loaded the project (with every entry's fingerprint), `studio.worker.exited` when it stopped on its own (its runs " +
      "are interrupted) and `studio.worker.failed` when none runs now (`failure` `load`: a new one could not load the project; " +
      "`crashes`: workers kept exiting on their own). Recent events are replayed first, then `studio.replayed`; the stream stays open.",
    parameters: [{ name: "Last-Event-ID", in: "header", description: "Replay only events after this id.", schema: { type: "string" } }],
    responses: { 200: { description: "The event stream.", body: "events" }, ...guarded }
  },
  {
    operationId: "streamDevOutput", method: "get", path: "/studio/v1/dev/output", tag: "Server",
    summary: "What the project's code prints, line by line: `studio.output` for each line, with the runs that were going on " +
      "when it came (a time, not an origin), and `studio.output.dropped` where lines are missing. The kept lines are replayed " +
      "first, then `studio.replayed`; the stream stays open. Secret values are replaced before a line is kept; lines are kept in " +
      "memory only. Only Studio's own page on this machine gets it, and a deployment keeps none.",
    parameters: [{ name: "Last-Event-ID", in: "header", description: "Replay only lines after this id.", schema: { type: "string" } }],
    responses: { 200: { description: "The event stream.", body: "events" }, ...guarded,
      400: error("The route takes no query parameter."),
      403: error("The request does not come from Studio's own page on this machine."),
      409: error("Nothing is kept here: content capture is off, or this server keeps no program's output.") }
  },
  {
    operationId: "letRunsFinish", method: "post", path: "/studio/v1/dev/reload/wait", tag: "Server", parameters: [],
    summary: "After a save, lets the runs that are going finish: the changed code is loaded when they have ended, not after " +
      "the ten seconds they had. For this one restart; new runs wait for the changed code too. It takes no body.",
    responses: { 200: { description: "How many runs the changed code waits for.", body: "StudioReloadWaits" }, ...guarded,
      409: error("No run is about to be stopped for changed code; always under omega serve, which watches no files.") }
  },
  {
    operationId: "getRunDrift", method: "get", path: "/studio/v1/runs/{runId}/drift", tag: "Runs",
    summary: "Whether the run ran on the graph its entry declares now (and which nodes changed since), and for each of its " +
      "checkpoints whether a run could be forked from it: `ok`, `warn` (code changed) or `blocked` (with the reason).",
    parameters: [{ name: "runId", in: "path", description: "The run id.", schema: { type: "string", minLength: 1 } }],
    responses: { 200: { description: "The run's drift.", body: "StudioRunDrift" }, ...guarded, 404: error("No run has this id.") }
  }
];
