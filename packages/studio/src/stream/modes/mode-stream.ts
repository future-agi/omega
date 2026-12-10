// `GET /studio/v1/runs/{runId}/stream?streamMode=values,updates`: one run in stream modes. It follows the run
// exactly as the raw stream does (the durable log from `Last-Event-ID`, then live events while it executes,
// then `studio.end`), and turns each stored event into the frames of the modes asked for (frames.ts): the SSE
// event is the mode, the data `{mode, runId, seq, ns, data}`, and only the last frame of an event carries its
// seq as the id, so a reconnect with that id resumes after the whole event. `subgraphs=false` leaves out nested
// graphs' frames. Like the raw stream, it is one of the clients an `onDisconnect: cancel` run counts.

import { parseRunEventId, StudioProtocolError, type StudioStreamEnd, type StudioStreamModeRequest, type StudioStreamReplayed } from "@omega/studio-protocol";
import type { StudioRouteContext } from "../../routes/route.js";
import { followStudioRun, studioRunExists } from "../run-follow.js";
import { StudioSseWriter } from "../sse-writer.js";
import { followStudioRunClient } from "./disconnect.js";
import { createAgentAnswerTracker } from "./agent-answer.js";
import { primeAgentAnswers, studioModeFrames, tracksAgentAnswers } from "./frames.js";
import { priorChat } from "../../threads/thread-messages.js";
import { orderedPrior } from "../ordered-prior.js";
import { readRunView } from "../../threads/run-views.js";

export async function serveModeStream(context: StudioRouteContext, runId: string, request: StudioStreamModeRequest): Promise<void> {
  const { req, state } = context;
  const header = req.headers["last-event-id"];
  const after = parseRunEventId(typeof header === "string" ? header : undefined) ?? 0;
  if (Number.isNaN(after)) {
    throw new StudioProtocolError("invalid_request", "Last-Event-ID on a run stream is the seq of the last event received (0 for all)", 400,
      { header: "last-event-id" });
  }
  if (!(await studioRunExists(state, runId))) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
  const writer = new StudioSseWriter(context.reply.stream(), state.heartbeatMs, state.streams);
  if (!writer.start()) return;
  const release = followStudioRunClient(state, runId);
  writer.onEnd(release);
  const fail = (error: string): void => {
    if (!writer.closed) release("stream-error");
    writer.event(undefined, "studio.error", { kind: "studio.error", runId, error });
    writer.end();
  };
  const answers = tracksAgentAnswers(request, state.calls?.contentLane) ? createAgentAnswerTracker() : undefined;
  // The stored events are the stream's opening frames (see run-stream.ts).
  let opening = true;
  const ordered = orderedPrior(request.modes.includes("values") ? async () => priorChat(state, (await readRunView(state, runId)).threadId, runId) : undefined,
    () => fail("the run's stream could not be read"));
  const follower = followStudioRun(state, runId, after, {
    ...(answers === undefined ? {} : { prime: (event) => ordered.notice(() => primeAgentAnswers(answers, event)) }),
    event: (seq, event) => ordered.event((prior) => {
      const frames = studioModeFrames(runId, seq, event, request, answers, prior);
      const data = frames.map((frame, index) => ({
        id: index === frames.length - 1 ? String(seq) : undefined, kind: frame.mode, data: { ...frame, ns: frame.ns === null ? null : [...frame.ns] }
      }));
      if (opening) writer.events(data, { opening: true });
      else data.forEach((frame) => writer.event(frame.id, frame.kind, frame.data));
    }),
    replayed: (lastSeq) => ordered.notice(() => {
      opening = false;
      const replayed: StudioStreamReplayed = { kind: "studio.replayed", runId, threadId: null, lastEventId: lastSeq === null ? null : String(lastSeq) };
      writer.event(undefined, replayed.kind, { ...replayed });
    }),
    end: (status, outputTruncation) => ordered.notice(() => {
      const end: StudioStreamEnd = { kind: "studio.end", runId, status, ...(outputTruncation === undefined ? {} : { outputTruncation }) };
      writer.event(undefined, end.kind, { ...end });
      writer.end();
    }),
    error: (message) => ordered.notice(() => fail(message))
  });
  writer.onEnd(() => follower.stop());
  await follower.ready;
}
