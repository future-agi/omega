/**
 * How long the model took to the first piece of its reply, for `ttft_ms` of `tui_turn_completed`: from the moment the request
 * left until the first text, thinking or tool call of the answer to it came back. The runtime measures it for each request; what
 * counts for a message is the first request of the run that answered it, on the full screen, in the line chat and in a script.
 */
import type { TraceEvent, TraceSink } from "@omega/core";
import { ownField } from "../own-fields.js";
import { bucketDurationMs } from "../telemetry/index.js";

export interface FirstPieces {
  /** Listens to every event that this sink records: a sink keeps only the last ones of a long answer. */
  listen(sink: Pick<TraceSink, "record">): void;
  /**
   * The two fields for a message that is over, and the end of all that is known so far. `traceId` is the one of its run, or
   * undefined when there was no answer. Without a measured time there are no fields: none is guessed.
   */
  take(traceId: string | undefined): { readonly ttft_ms?: number; readonly ttft_bucket?: string };
}

export function createFirstPieces(): FirstPieces {
  const byRun = new Map<string, unknown>();
  const observe = ({ kind, traceId, data }: TraceEvent): void => {
    // The first request of a run counts, also when nobody knows its time.
    if (kind === "model.responded" && !byRun.has(traceId))
      byRun.set(traceId, ownField(data, "timeToFirstChunkMs"));
  };
  return {
    listen(sink) {
      const record = sink.record.bind(sink);
      sink.record = async (event) => {
        await record(event);
        observe(event);
      };
    },
    take(traceId) {
      const ms = traceId === undefined ? undefined : byRun.get(traceId);
      byRun.clear();
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return {};
      const whole = Math.round(ms);
      return { ttft_ms: whole, ttft_bucket: bucketDurationMs(whole) };
    },
  };
}
