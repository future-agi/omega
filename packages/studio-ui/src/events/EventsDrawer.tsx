// ⋯ > Events (UX spec §4.16): the run's events with their internal names, for looking under the hood. It reads
// the run's stream in the modes chosen (events by default; any of the eight, together), from the start, and
// keeps following while the run executes. "Parent only" hides the frames of nested graphs. The selected modes'
// rows are retained while a same-target replacement replay is pending; a stopped stream offers Read again.
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { STUDIO_STREAM_MODES, type StudioStreamMode } from "@omega/studio-protocol/client";
import type { DrawerProps } from "../app/registry.js";
import { AWAY_LANDMARKS, useFocusCustody } from "../app/focus-custody.js";
import { DEFAULT_EVENT_MODES, namespaceLabel, visibleRows } from "./events-model.js";
import { EventRetentionNotice, EventStreamFoot } from "./EventStream.js";
import { sameEventDisplay, useEventRead, type ShownEvent } from "./useEventRead.js";
import { SafeText, valueText } from "../render/SafeText.js";
import type { RereadToken } from "../app/reread-admission.js";
import "./events.css";

type ScrollAnchor = {
  readonly binding: RereadToken | undefined;
  readonly window: object | undefined;
  readonly key: string | null;
  readonly offset: number;
  readonly top: number;
};

export function EventsDrawer({ runId, close }: DrawerProps): ReactElement {
  const [modes, setModes] = useState<readonly StudioStreamMode[]>(DEFAULT_EVENT_MODES);
  const [parentOnly, setParentOnly] = useState(false);
  const [find, setFind] = useState("");
  const searchText = useMemo(() => new WeakMap<ShownEvent, string>(), []);
  const region = useRef<HTMLElement>(null);
  const custody = useFocusCustody({
    container: { get element() { return region.current; } },
    landmarks: AWAY_LANDMARKS
  });
  const list = useRef<HTMLOListElement>(null);
  const scroll = useRef<ScrollAnchor | undefined>(undefined);
  const { rows, dropped, state, retry, binding, window } = useEventRead(runId, modes);
  const shown = useMemo(() => {
    const eligible = visibleRows(rows, parentOnly) as readonly ShownEvent[];
    const query = find.toLowerCase();
    if (query === "") return eligible;
    return eligible.filter((row) => {
      let text = searchText.get(row);
      if (text === undefined) {
        text = [Object.hasOwn(row, "what") ? row.what : "", Object.hasOwn(row, "detail") ? row.detail : "",
          Object.hasOwn(row, "ns") ? namespaceLabel(row.ns) : "", Object.hasOwn(row, "json") ? row.json : ""].join("\n").toLowerCase();
        searchText.set(row, text);
      }
      return text.includes(query);
    });
  }, [rows, parentOnly, find, searchText]);
  const rememberScroll = useCallback(() => {
    const element = list.current;
    if (element === null) return;
    const top = element.getBoundingClientRect().top;
    const row = Array.from(element.children).find((child) => child.getBoundingClientRect().bottom > top);
    scroll.current = { binding, window, top: element.scrollTop, key: row?.getAttribute("data-event-key") ?? null,
      offset: row === undefined ? 0 : row.getBoundingClientRect().top - top };
  }, [binding, window]);
  useLayoutEffect(() => {
    const element = list.current;
    const before = scroll.current;
    if (element !== null && before?.binding !== undefined && binding !== undefined && sameEventDisplay(before.binding, binding)
      && before.window !== undefined && before.window !== window) {
      const row = before.key === null ? undefined : Array.from(element.children).find((child) => child.getAttribute("data-event-key") === before.key);
      if (row === undefined) element.scrollTop = before.top;
      else element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - before.offset;
    }
    // User scroll during a slow replay remains the replacement's point of regard.
    rememberScroll();
  }, [binding, window, shown, rememberScroll]);
  const toggle = (mode: StudioStreamMode) => setModes((current) => current.includes(mode) ? current.filter((item) => item !== mode) : [...current, mode]);
  return (
    <section ref={region} tabIndex={-1} className="events-drawer" aria-label="Events" data-testid="events-drawer" data-state={state}>
      <header className="events-head">
        <h2 className="panel-title">Events</h2>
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
        <label>
          Find <input type="search" aria-label="Find" data-testid="events-find" value={find}
            onChange={(event) => setFind(event.target.value)} onKeyDown={(event) => {
              if (event.key === "Escape" && find !== "") { event.preventDefault(); event.stopPropagation(); setFind(""); }
            }} />
        </label>
        <span role="status" data-testid="events-find-count">{`${shown.length} of ${rows.length} rows`}</span>
        <button type="button" className="icon-button" aria-label="Close events" onClick={close}>×</button>
      </header>
      <EventRetentionNotice dropped={dropped} />
      {/* The drawer's scroll box is a native Tab stop. This drawer has no local custom Tab handler. */}
      <ol ref={list} onScroll={rememberScroll} className="events-list" data-testid="events-list" tabIndex={0} aria-label="Events">
        {shown.map((row) => (
          <li key={row.key} data-event-key={row.key} className="events-row" data-testid="event-row" data-mode={row.mode} data-ns={namespaceLabel(row.ns)}>
            <span className="events-seq">{row.seq}</span>
            <span className="events-mode-tag">{row.mode}</span>
            <span className="events-ns">{namespaceLabel(row.ns)}</span>
            <span className="events-what">{row.what}</span>
            <span className="events-node">{row.node ?? ""}</span>
            <span className="events-detail">{row.detail}</span>
            {(row.mode === "values" || row.mode === "updates") && Object.hasOwn(row, "json") && (
              <EventPayload key={`${runId}:${row.key}`} json={row.json} />
            )}
          </li>
        ))}
      </ol>
      {find !== "" && shown.length === 0 && rows.length > 0 && state !== "reading" && state !== "superseded" && (
        <p className="quiet events-empty" data-testid="events-no-match">No events match Find.</p>
      )}
      <EventStreamFoot state={state} shown={find !== "" && state !== "reading" ? rows.length : shown.length}
        retry={retry} retryRef={custody.control("events-retry")} />
    </section>
  );
}

function EventPayload({ json }: { readonly json: string }): ReactElement {
  const [open, setOpen] = useState(false);
  const text = useMemo(() => {
    if (!open) return undefined;
    const frame: unknown = JSON.parse(json);
    const data = typeof frame === "object" && frame !== null && Object.hasOwn(frame, "data")
      ? (frame as { readonly data: unknown }).data : undefined;
    return valueText(data);
  }, [json, open]);
  return (
    <div className="events-payload">
      <button type="button" className="link-button" aria-expanded={open} data-testid="event-payload-toggle"
        onClick={() => setOpen((current) => !current)}>Payload</button>
      {open && <SafeText value={text} testId="event-payload" />}
    </div>
  );
}
