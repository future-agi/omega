// `GET /studio/v1/runs/{runId}/stream`: one run's events as SSE, resumable. `Last-Event-ID: N` sends the
// events stored after seq N (`0`, or none, sends them all), then live ones while the run executes here,
// then a `studio.end` frame with the status it stopped with. After a restart the same ids come from the
// same durable log. One `studio.replayed` frame marks the end of the stored part; neither frame has an id.
// `?streamMode=` asks for stream modes instead (modes/mode-stream.ts). Each stream counts as a client of the
// run for `onDisconnect: cancel` (modes/disconnect.ts).

import { parseRunEventId, parseStudioStreamModes, StudioProtocolError, type StudioStreamEnd, type StudioStreamReplayed } from "@omega/studio-protocol";
import type { StudioRouteContext } from "../routes/route.js";
import { followStudioRun, studioRunExists } from "./run-follow.js";
import { StudioSseWriter } from "./sse-writer.js";
import { followStudioRunClient } from "./modes/disconnect.js";
import { serveModeStream } from "./modes/mode-stream.js";

/** Validates stream options before a create-and-stream request can start a run. */
export function runStreamRequest(context: StudioRouteContext) {
  const modes = parseStudioStreamModes(context.url.searchParams);
  const { req } = context;
  const header = req.headers["last-event-id"];
  const after = parseRunEventId(typeof header === "string" ? header : undefined) ?? 0;
  if (Number.isNaN(after)) {
    throw new StudioProtocolError("invalid_request", "Last-Event-ID on a run stream is the seq of the last event received (0 for all)", 400,
      { header: "last-event-id" });
  }
  return { modes, after };
}

export async function serveRunStream(context: StudioRouteContext, runId: string): Promise<void> {
  const { modes, after } = runStreamRequest(context);
  if (modes !== undefined) return serveModeStream(context, runId, modes);
  const { state } = context;
  if (!(await studioRunExists(state, runId))) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
  const writer = new StudioSseWriter(context.reply.stream(), state.heartbeatMs, state.streams);
  if (!writer.start()) return;
  writer.onEnd(followStudioRunClient(state, runId));
  // The stored events are the stream's opening frames: a long answer makes their sum exceed what a slow reader may leave
  // unread, so they never count towards that bound; only what is sent after them does (sse-writer.ts).
  let opening = true;
  const follower = followStudioRun(state, runId, after, {
    event: (seq, event) => {
      if (opening) writer.events([{ id: String(seq), kind: String(event.kind ?? "workflow.event"), data: event }], { opening: true });
      else writer.event(String(seq), String(event.kind ?? "workflow.event"), event);
    },
    replayed: (lastSeq) => {
      opening = false;
      const replayed: StudioStreamReplayed = { kind: "studio.replayed", runId, threadId: null, lastEventId: lastSeq === null ? null : String(lastSeq) };
      writer.event(undefined, replayed.kind, { ...replayed });
    },
    end: (status, outputTruncation) => {
      const supersededBy = status === "cancelled" ? state.devStore.policies.get(runId)?.supersededBy : undefined;
      const end: StudioStreamEnd = {
        kind: "studio.end", runId, status, ...(supersededBy === undefined ? {} : { supersededBy }), ...(outputTruncation === undefined ? {} : { outputTruncation })
      };
      writer.event(undefined, end.kind, { ...end });
      writer.end();
    },
    error: (message) => { writer.event(undefined, "studio.error", { kind: "studio.error", runId, error: message }); writer.end(); }
  });
  writer.onEnd(() => follower.stop());
  await follower.ready;
}
