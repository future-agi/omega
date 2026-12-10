// Transport custody belongs to the shared primitive. This cache is display only: it never admits a read or frame.
import { useEffect, useState } from "react";
import type { StudioModeFrame, StudioStreamMode } from "@omega/studio-protocol/client";
import { useRereadStream, type RereadStreamAdmission, type RereadToken } from "../app/reread-admission.js";
import { eventRow, keepRow, type EventRow, type KeptRows } from "./events-model.js";

export type ShownEvent = EventRow & { readonly json: string };
export type StreamState = "reading" | "live" | "ended" | "failed" | "superseded";
interface Display {
  // Only the initial, pre-replay partial window is local; admitted rows belong to projection.retained.
  readonly partial: readonly ShownEvent[] | undefined;
  readonly dropped: number;
  readonly token: RereadToken;
  /** Semantic replacement window for scroll restoration; never an admission identity. */
  readonly window: object;
  readonly ended: boolean;
}
const EMPTY: readonly ShownEvent[] = [];
// Canonical display fields retain rows across readiness/recovery epochs; the primitive still fences every read/frame.
export function sameEventDisplay(before: RereadToken, now: RereadToken): boolean {
  return before.owner === now.owner && before.projectOwner === now.projectOwner && before.apiIdentity === now.apiIdentity
    && before.target === now.target;
}
export function useEventRead(runId: string | undefined, modes: readonly StudioStreamMode[]) {
  const [display, setDisplay] = useState<Display>();
  const read: RereadStreamAdmission<ShownEvent> = useRereadStream<ShownEvent>({
    entity: `events:${runId ?? ""}`,
    target: JSON.stringify([runId ?? null, modes]),
    open: (api, attempt) => {
      const token = read.token; // Captured by this rendered action; never a lookup of a later token/API.
      const replacing = display !== undefined && sameEventDisplay(display.token, token)
        && (read.projection.retained ?? display.partial ?? EMPTY).length > 0;
      const window = {};
      let staged: KeptRows<ShownEvent> = { rows: [], dropped: 0 };
      let replayed = false;
      let ended = false;
      const publishDisplay = () => setDisplay({ token, window, partial: replayed ? undefined : staged.rows, dropped: staged.dropped, ended });
      if (runId === undefined || modes.length === 0) {
        // A completed empty selection, not a transport read and never the superseded projection.
        attempt.frame(() => { ended = true; replayed = attempt.replayed([]); publishDisplay(); });
        return { done: Promise.resolve() };
      }
      return api.streamRunModes(runId, modes, {
        lastEventId: "0", signal: attempt.signal,
        onFrame: (frame) => { attempt.frame(() => {
          if (frame.event === "studio.replayed") {
            if (attempt.replayed(staged.rows)) { replayed = true; publishDisplay(); }
            return;
          }
          if (frame.event === "studio.end") {
            ended = true;
            if (replayed && attempt.update(staged.rows)) publishDisplay();
            return;
          }
          if (frame.event.startsWith("studio.")) return;
          const parsed = JSON.parse(frame.data) as StudioModeFrame;
          staged = keepRow(staged, { ...eventRow(parsed, staged.rows.length + staged.dropped), json: frame.data });
          if (replayed) { if (attempt.update(staged.rows)) publishDisplay(); }
          // Initial partial data can remain after failure. A replacement never overwrites it before its barrier.
          else if (!replacing) publishDisplay();
        }); }
      }); // The primitive reports current terminal failures; replay still does not settle the lifetime.
    }
  });
  useEffect(() => {
    const attempt = read.reread();
    return () => attempt?.cancel();
    // current also changes with ancestor admission; token alone misses a denied-to-enabled transition.
    // Unlike reread/open, current is stable across display updates, which must not reopen the stream.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read.token, read.current]);
  const held = display !== undefined && sameEventDisplay(display.token, read.token) ? display : undefined;
  const state: StreamState = read.projection.state === "superseded" ? "superseded"
    : read.projection.state === "loading" ? "reading" : read.projection.state === "error" ? "failed"
      : held?.ended ? "ended" : "live";
  return { rows: read.projection.retained ?? held?.partial ?? EMPTY, dropped: held?.dropped ?? 0, window: held?.window, binding: held?.token,
    state, retry: read.current() ? () => { read.reread(); } : undefined };
}
