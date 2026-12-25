/**
 * When a long workflow goes to a custom `encodeTrace` before its end, and what goes then.
 *
 * Under a caller's trace the agent runs of a workflow (or of another run with no `run.started`) share its trace. That
 * trace waits for the workflow's end, so that a short workflow is one delivery. A long one goes out in pieces: held to
 * its end it would be encoded in one go, which stops the process for seconds, and past `maxQueue` it would be dropped.
 *
 * A piece is due when an agent run ends and `PIECE_EVENTS` events wait. It carries whole agent runs: the events of an
 * agent run still going on stay, so its span, cost and timeline are sent once, complete. When the queue is more than
 * half full, every agent run that ends makes a piece due, and any event does once `PIECE_EVENTS` wait: that piece takes
 * the runs still going on too, and the encoder holds back their open spans.
 *
 * Cutting a piece reads every event that waits. So that many runs going on at once are not read again at each end, a
 * piece waits for one ended run in every `EVENTS_READ_PER_RUN` waiting events, and one that takes the runs still going on
 * waits until the trace has doubled, or has filled half the room the queue had left.
 *
 * Internal: `otel-egress.ts` calls this; the package does not export it. Pure: no I/O.
 */

import { hasOpenOtherRun } from "./trace-call-lifecycle.js";
import type { TraceEvent } from "./types.js";

/** Encoding this many events takes a few milliseconds. */
const PIECE_EVENTS = 250;
const EVENTS_READ_PER_RUN = 250;

/** The events of one trace that wait. */
export interface PieceBuffer {
  events: TraceEvent[];
  firstSeenMs: number;
  /** Agent runs that ended since the last piece. */
  ended?: number;
  /** How many events were left after a piece that took the runs still going on too. */
  left?: number;
}

/**
 * Sends the piece that is due, if any, after `event` was added to its trace's buffer. The piece leaves the buffer, and
 * `send` puts back what the encoder holds before it returns. `queued`: the events waiting in the whole sink.
 */
export function sendPiece(
  traces: Map<string, PieceBuffer>,
  event: TraceEvent,
  queued: number,
  maxQueue: number,
  send: (piece: TraceEvent[], firstSeenMs: number) => void,
): void {
  const buffer = traces.get(event.traceId);
  if (buffer === undefined) return;
  const size = buffer.events.length;
  const crowded = queued > maxQueue / 2;
  const enough = size >= Math.min(PIECE_EVENTS, Math.max(1, Math.floor(maxQueue / 2)));
  if (endsAgentRun(event)) buffer.ended = (buffer.ended ?? 0) + 1;
  const whole =
    endsAgentRun(event) && (enough || crowded) && buffer.ended! * EVENTS_READ_PER_RUN >= size;
  const left = buffer.left ?? 0;
  if (!whole && !(crowded && enough && size - left >= Math.min(left, (maxQueue - left) / 2)))
    return;
  // Only a workflow, or another run with no `run.started`, keeps the ended runs of its agents waiting.
  if (hasOpenOtherRun(buffer.events)) {
    const goingOn = whole ? openAgentRuns(buffer.events) : new Set<string>();
    const piece = buffer.events.filter((item) => !goingOn.has(item.runId));
    buffer.events = buffer.events.filter((item) => goingOn.has(item.runId));
    send(piece, buffer.firstSeenMs);
    if (buffer.events.length === 0) traces.delete(event.traceId);
  }
  buffer.ended = 0;
  if (!whole) buffer.left = buffer.events.length;
}

function endsAgentRun(event: TraceEvent): boolean {
  return (
    event.kind === "run.finished" || event.kind === "run.failed" || event.kind === "run.cancelled"
  );
}

/** The ids of the agent runs that have started and not ended. */
function openAgentRuns(events: readonly TraceEvent[]): Set<string> {
  const open = new Set<string>();
  for (const event of events) if (event.kind === "run.started") open.add(event.runId);
  for (const event of events) if (endsAgentRun(event)) open.delete(event.runId);
  return open;
}
