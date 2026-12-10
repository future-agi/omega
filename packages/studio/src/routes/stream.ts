// `/studio/v1` streams: one run's events, or every run on a thread, as resumable Server-Sent Events read
// with fetch (they need the Authorization header, which EventSource cannot send); and the project change stream,
// every run's status and thread and what waits for a person, whoever changed them.

import { serveChangeStream } from "../changes/change-stream.js";
import { serveRunStream } from "../stream/run-stream.js";
import { serveThreadStream } from "../stream/thread-stream.js";
import type { StudioRoute } from "./route.js";
import { runIdOf } from "./runs.js";
import { threadIdOf } from "./threads.js";

export const streamRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/runs/{runId}/stream", group: "api", operationId: "streamRun",
    handle: (context) => serveRunStream(context, runIdOf(context))
  },
  {
    method: "GET", path: "/studio/v1/threads/{threadId}/stream", group: "api", operationId: "streamThread",
    handle: (context) => serveThreadStream(context, threadIdOf(context))
  },
  { method: "GET", path: "/studio/v1/changes/stream", group: "api", operationId: "streamChanges", handle: serveChangeStream }
];
