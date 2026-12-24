// A turn's event stream in the Raw reading level (STUDIO-10X §6.4 "Raw": SF's eight stream modes, Pretty / JSON): the
// run's frames with their internal names, for looking under the hood. It reads the stream in the modes chosen (events
// by default; any of the eight, together), from the start, and keeps following while the turn runs. Pretty is one row
// per frame (its seq, mode, graph, kind, step, detail); JSON is each frame as the server sent it. "Parent only" hides
// the frames of nested graphs. It sits in the story, under its turn: never over the story, the header or the composer.
// The modes, Parent only and the format are behind one "Stream options" disclosure, so a turn read raw adds one
// control to the page, not eleven (calm rule 14); the line beside it says what is chosen. A stream that stopped says
// so, with Read again (which reads it again from the start), below rows it already showed too (run-graph-9).

import { useMemo, useRef, useState, type ReactElement, type ReactNode, type RefCallback } from "react";
import { STUDIO_STREAM_MODES, type StudioStreamMode } from "@omega/studio-protocol/client";
import { AWAY_LANDMARKS, useFocusCustody } from "../app/focus-custody.js";
import { DEFAULT_EVENT_MODES, MAX_EVENT_ROWS, namespaceLabel, visibleRows } from "./events-model.js";
import { useEventRead, type ShownEvent, type StreamState } from "./useEventRead.js";
import "./events.css";


/** `more`: what else the options hold, last in their row (Raw puts Copy ids there). */
export function EventStream({ runId, more }: { readonly runId: string; readonly more?: ReactNode }): ReactElement {
  const region = useRef<HTMLElement>(null);
  const custody = useFocusCustody({
    container: { get element() { return region.current; } },
    landmarks: AWAY_LANDMARKS
  });
  const [modes, setModes] = useState<readonly StudioStreamMode[]>(DEFAULT_EVENT_MODES);
  const [parentOnly, setParentOnly] = useState(false);
  const [json, setJson] = useState(false);
  const [options, setOptions] = useState(false);
  const { rows, dropped, state, retry } = useEventRead(runId, modes);
  // The inline list remains in document flow (not a nested scrollbox). Keeping its keyed rows keeps the story's
  // geometry/scroll anchoring through pending and failed replacement; no scroll or focus is scheduled on completion.
  const shown = useMemo(() => visibleRows(rows, parentOnly) as readonly ShownEvent[], [rows, parentOnly]);
  const toggle = (mode: StudioStreamMode) => setModes((current) => current.includes(mode) ? current.filter((item) => item !== mode) : [...current, mode]);
  const said = `${modes.length === 0 ? "no modes" : modes.join(", ")}${parentOnly ? ", parent only" : ""} · ${json ? "JSON" : "Pretty"}`;
  return (
    <section ref={region} tabIndex={-1} className="event-stream" aria-label="Event stream" data-testid="event-stream" data-state={state}>
      {/* One quiet control (calm rule 14): the modes, Parent only and the format sit behind it; it says what is chosen. */}
      <div className="events-options">
        <button type="button" className="text-button events-options-toggle" aria-expanded={options} data-testid="events-options"
          onClick={() => setOptions(!options)}>
          {options ? "Hide stream options" : "Stream options"}
        </button>
        <span className="quiet events-said" data-testid="events-said">{said}</span>
      </div>
      {options && (
        <div className="events-head">
          <div className="events-modes" role="group" aria-label="Stream modes">
            {STUDIO_STREAM_MODES.map((mode) => (
              <button key={mode} type="button" className="events-mode" aria-pressed={modes.includes(mode)} data-testid={`mode-${mode}`}
                onClick={() => toggle(mode)}>{mode}</button>
            ))}
          </div>
          <label className="events-filter">
            <input type="checkbox" checked={parentOnly} data-testid="events-parent-only" onChange={(event) => setParentOnly(event.target.checked)} />
            Parent only
          </label>
          <div className="segmented" role="group" aria-label="Show events as">
            <button type="button" aria-pressed={!json} onClick={() => setJson(false)} data-testid="events-pretty">Pretty</button>
            <button type="button" aria-pressed={json} onClick={() => setJson(true)} data-testid="events-json">JSON</button>
          </div>
          {more}
        </div>
      )}
      <EventRetentionNotice dropped={dropped} />
      <ol className="events-list" data-testid="raw-list" data-view={json ? "json" : "pretty"}>
        {shown.map((row) => (
          <li key={row.key} className={json ? "events-row events-row-json" : "events-row"} data-testid="event-row" data-mode={row.mode} data-ns={namespaceLabel(row.ns)}>
            {json ? <code className="events-json">{row.json}</code> : (
              <>
                <span className="events-seq">{row.seq}</span>
                <span className="events-mode-tag">{row.mode}</span>
                <span className="events-ns">{namespaceLabel(row.ns)}</span>
                <span className="events-what">{row.what}</span>
                <span className="events-node">{row.node ?? ""}</span>
                <span className="events-detail">{row.detail}</span>
              </>
            )}
          </li>
        ))}
      </ol>
      <EventStreamFoot state={state} shown={shown.length} retry={retry} retryRef={custody.control("events-retry")} />
    </section>
  );
}

export function EventRetentionNotice({ dropped }: { readonly dropped: number }): ReactElement {
  return (
    <div role="status" aria-live="polite" data-testid="events-retention-status">
      {dropped > 0 && <p className="quiet" data-testid="events-dropped">
        {`Showing the newest ${MAX_EVENT_ROWS.toLocaleString("en-US")} events; ${dropped.toLocaleString("en-US")} earlier ${dropped === 1 ? "event is" : "events are"} not shown.`}
      </p>}
    </div>
  );
}

/**
 * Under the list: a stream that stopped (an alert with Read again, whether or not rows show), else, with no rows,
 * distinguish a read still in progress from a settled empty selection.
 */
export function EventStreamFoot({ state, shown, retry, retryRef }: {
  readonly state: StreamState; readonly shown: number; readonly retry: (() => void) | undefined;
  readonly retryRef?: RefCallback<HTMLButtonElement>;
}): ReactElement | null {
  if (state === "superseded") return null;
  if (state !== "failed" && shown > 0) return null;
  return (
    <>
      {state === "failed" ? (
        <p className="quiet events-empty" role="alert" data-testid="events-stopped">
          The event stream stopped.{" "}
          {retry !== undefined && <button ref={retryRef} type="button" className="text-button" onClick={retry} data-testid="events-retry">Read again</button>}
        </p>
      ) : shown === 0 && (state === "reading"
        ? <p className="quiet events-empty" role="status">Reading events…</p>
        : <p className="quiet events-empty">No events in these modes yet.</p>)}
    </>
  );
}
