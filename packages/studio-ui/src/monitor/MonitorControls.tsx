import { useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { STUDIO_RUN_ANALYTICS_MAX_BUCKETS } from "@omega/studio-protocol/client";
import { formatCount } from "./monitor-model.js";
import {
  activeMonitorRange, MONITOR_BUCKET_MS, MONITOR_RANGES, monitorBrowserZone, monitorBucketCount, monitorDateToInput, monitorInputToDate,
  monitorPresetQuery, type MonitorBucket, type MonitorBy, type MonitorQuery
} from "./monitor-time.js";

export interface MonitorControlsProps {
  readonly query: MonitorQuery;
  readonly onChange: (next: MonitorQuery) => void;
  readonly now: () => Date;
  readonly busy: boolean;
  readonly narrow?: boolean | undefined;
  /** Whether the charts draw one line per group, and how Split by turns that on or off. */
  readonly split?: boolean | undefined;
  readonly onSplit?: ((on: boolean) => void) | undefined;
  readonly splitFilter?: ReactNode;
  readonly localWindowNote?: string | undefined;
}

type Field = "since" | "until" | "bucket" | "clock";
interface Draft { readonly base: string; readonly since?: string; readonly until?: string; readonly message?: { readonly field: Field; readonly text: string } | undefined }

const BUCKET_LABEL = { "5m": "5 min", hour: "Hour", day: "Day" } as const;
const BUCKETS = (["5m", "hour", "day"] as const).map((id) => ({ id, label: BUCKET_LABEL[id] }));
const MAX_BUCKETS = STUDIO_RUN_ANALYTICS_MAX_BUCKETS;
const MAX_WORDS = formatCount(MAX_BUCKETS);
const BY_OPTIONS: Record<MonitorBy, string> = { entry: "Entry", model: "Model", status: "Status" };
const MESSAGE_ID = "monitor-controls-message", BODY_ID = "monitor-controls-body";

const withinLimit = (count: number | null): boolean => count !== null && count <= MAX_BUCKETS;

function fittingBucket(query: MonitorQuery): MonitorBucket | undefined {
  const start = Date.parse(query.since), end = Date.parse(query.until);
  return BUCKETS.slice(BUCKETS.findIndex(({ id }) => id === query.bucket))
    .find(({ id }) => withinLimit(monitorBucketCount(start, end, id, query.zone)))?.id;
}

export function MonitorControls({ query, onChange, now, busy, narrow = false, split = false, onSplit, splitFilter,
  localWindowNote }: MonitorControlsProps): ReactElement {
  const base = JSON.stringify(query);
  const [stored, setDraft] = useState<Draft>({ base });
  const [expanded, setExpanded] = useState(false);
  const draft = stored.base === base ? stored : { base };
  const since = Date.parse(query.since), end = Date.parse(query.until);
  const height = narrow ? 44 : 32;
  const at = now(), range = activeMonitorRange(query, at);
  const clock = query.zone === undefined ? "utc" : "local";
  const browserZone = query.zone ?? monitorBrowserZone();
  const clocks = [{ id: "local", label: `Your time (${browserZone})` }, { id: "utc", label: "UTC" }] as const;
  const clockLabel = clock === "utc" ? "UTC" : "Your time";
  const fieldClock = clock === "utc" ? "UTC" : "your time";
  const summary = `${range === undefined ? "Custom" : `Last ${range.label}`} · ${BUCKET_LABEL[query.bucket]} · ${clockLabel} · ${split ? `Split by ${BY_OPTIONS[query.by]}` : "No split"}`;
  const ask = (next: MonitorQuery) => { setDraft({ base }); onChange(next); return true; };
  const wrong = (field: Field, text: string, values: Draft = draft) => {
    setDraft({ ...values, message: { field, text } });
    return false;
  };

  const chooseBucket = (bucket: MonitorBucket) => {
    if (bucket === query.bucket) return true;
    const count = monitorBucketCount(since, end, bucket, query.zone);
    if (withinLimit(count)) return ask({ ...query, bucket });
    const reason = (unit: string) => count === null ? `: the server returns at most ${MAX_WORDS} ${unit}buckets.`
      : `: it would need ${formatCount(count)} ${unit}buckets and the server returns at most ${MAX_WORDS}.`;
    return wrong("bucket", bucket === "5m"
      ? `5 minutes is not available for this range${reason("")} Choose Hour, or a range of ${Math.floor((MAX_BUCKETS - 1) * MONITOR_BUCKET_MS["5m"] / MONITOR_BUCKET_MS.hour)} hours or less.`
      : bucket === "hour"
      ? `Hour is not available for this range${reason("hourly ")} Choose Day, or a range of ${Math.floor((MAX_BUCKETS - 1) * MONITOR_BUCKET_MS.hour / MONITOR_BUCKET_MS.day)} days or less.`
      : `Day is not available for this range${reason("daily ")} Choose a shorter range.`);
  };
  const chooseClock = (id: (typeof clocks)[number]["id"]) => {
    if (id === clock) return true;
    const next = { ...query, zone: id === "utc" ? undefined : browserZone };
    // Re-align a preset; a custom range keeps its instants as the clock changes.
    const window = range === undefined ? next : { ...monitorPresetQuery(next, range.id, at), bucket: query.bucket };
    const bucket = fittingBucket(window);
    if (bucket === undefined) return wrong("clock", `This range needs more than ${MAX_WORDS} days on that clock. Choose a shorter range.`);
    return ask({ ...window, bucket });
  };
  const edit = (field: "since" | "until", value: string) => {
    const next: Draft = { ...draft, [field]: value, message: undefined };
    const from = next.since === undefined ? query.since : monitorInputToDate(next.since, query.zone);
    const to = next.until === undefined ? query.until : monitorInputToDate(next.until, query.zone);
    if (from === null) return wrong("since", "Enter a valid start date and time on this clock.", next);
    if (to === null) return wrong("until", "Enter a valid end date and time on this clock.", next);
    if (Date.parse(from) >= Date.parse(to)) return wrong(field, "The start must be before the end.", next);
    // Use a coarser bucket if the server cannot return the full range at the selected size.
    const window = { ...query, since: from, until: to };
    const bucket = fittingBucket(window);
    if (bucket === undefined) return wrong(field, `This range is too long: the server returns at most ${MAX_WORDS} daily buckets. Choose a shorter range.`, next);
    return ask({ ...window, bucket });
  };

  const chooseSplit = (value: string) => {
    if (value === "none") { onSplit?.(false); return; }
    onSplit?.(true);
    if (value !== query.by) ask({ ...query, by: value as MonitorBy });
  };
  const input: CSSProperties = {
    minHeight: height, boxSizing: "border-box", width: "100%", minWidth: 0, padding: "0 10px",
    border: "1px solid var(--border)", borderRadius: "var(--radius)", backgroundColor: "var(--surface)", fontSize: 13
  };
  const invalid = (field: Field) => draft.message?.field === field;
  const described = (field: Field) => invalid(field) ? MESSAGE_ID : undefined;
  const open = !narrow || expanded;

  return (
    <div role="group" aria-label="Monitor filters" aria-busy={busy} data-testid="monitor-controls" style={{ minWidth: 0, paddingBottom: 12, borderBottom: "1px solid var(--border)" }}>
      {narrow && <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: open ? 12 : 0 }}>
        <button type="button" className="button" data-variant="secondary" data-testid="monitor-controls-summary"
          aria-expanded={open} aria-controls={BODY_ID} onClick={() => setExpanded((value) => !value)}
          style={{ minHeight: height, flex: "1 1 auto", textAlign: "left", whiteSpace: "normal" }}>{summary}</button>
        {!open && splitFilter}
      </div>}
      <div id={BODY_ID} hidden={!open}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: narrow ? 12 : 12, minWidth: 0 }}>
          <Labelled id="monitor-range-label" label="Range" narrow={narrow}>
            <RadioButtons labelId="monitor-range-label" testId="monitor-range" items={MONITOR_RANGES} checked={range?.id}
              choose={(id) => ask(monitorPresetQuery(query, id, at))} height={height}>
              {range === undefined && <span data-testid="monitor-range-custom" style={{ minHeight: height, display: "inline-flex", alignItems: "center", padding: "0 10px", boxSizing: "border-box",
                background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 4, fontSize: 13, fontWeight: 500, color: "var(--text)", boxShadow: "var(--ds-shadow-raised)" }}>Custom</span>}
            </RadioButtons>
          </Labelled>
          <Labelled label={`From (${fieldClock})`} narrow={narrow} wide>
            <input type="datetime-local" data-testid="monitor-since" value={draft.since ?? monitorDateToInput(query.since, query.zone)}
              onChange={(event) => edit("since", event.target.value)} aria-invalid={invalid("since")} aria-describedby={described("since")} style={input} />
          </Labelled>
          <Labelled label={`To (${fieldClock})`} narrow={narrow} wide>
            <input type="datetime-local" data-testid="monitor-until" value={draft.until ?? monitorDateToInput(query.until, query.zone)}
              onChange={(event) => edit("until", event.target.value)} aria-invalid={invalid("until")} aria-describedby={described("until")} style={input} />
          </Labelled>
          <Labelled id="monitor-bucket-label" label="Per" narrow={narrow}>
            <RadioButtons labelId="monitor-bucket-label" testId="monitor-bucket" describedBy={described("bucket")} items={BUCKETS}
              checked={query.bucket} choose={chooseBucket} height={height} />
          </Labelled>
          <Labelled id="monitor-clock-label" label="Clock" narrow={narrow}>
            <RadioButtons labelId="monitor-clock-label" testId="monitor-clock" describedBy={described("clock")} items={clocks}
              checked={clock} choose={chooseClock} height={height} />
          </Labelled>
          <Labelled label="Split by" narrow={narrow}>
            <select className="ds-select" data-testid="monitor-by" value={split ? query.by : "none"} onChange={(event) => chooseSplit(event.target.value)}
              style={{ ...input, width: narrow ? "100%" : "auto" }}>
              <option value="none">None</option>
              {Object.entries(BY_OPTIONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </Labelled>
          {open && splitFilter}
          {draft.message !== undefined && (
            <p id={MESSAGE_ID} data-testid="monitor-controls-message" className="form-problem" role="alert" style={{ flexBasis: "100%" }}>
              {draft.message.text}
            </p>
          )}
        </div>
      </div>
      {localWindowNote !== undefined && <p data-testid="monitor-local-days" className="muted" style={{ margin: "4px 0 0", fontSize: 12 }}>{localWindowNote}</p>}
    </div>
  );
}

const radioStyle = (height: number): CSSProperties => ({ minHeight: height, height: height === 32 ? 28 : height, padding: "0 10px" });

function RadioButtons<T extends string>({ labelId, testId, describedBy, items, checked, choose, height, children }: {
  readonly labelId: string; readonly testId: string; readonly describedBy?: string | undefined;
  readonly items: readonly { readonly id: T; readonly label: string }[];
  readonly checked: T | undefined; readonly choose: (id: T) => boolean; readonly height: number; readonly children?: ReactNode;
}): ReactElement {
  return <div className="ds-seg" role="radiogroup" aria-labelledby={labelId} aria-describedby={describedBy}>
    {items.map(({ id, label }, index) => (
      <button key={id} type="button" role="radio" className="button" data-variant="secondary" data-testid={`${testId}-${id}`}
        aria-checked={checked === id} tabIndex={checked === id || checked === undefined && index === 0 ? 0 : -1} style={radioStyle(height)}
        onClick={(event) => {
          if (!choose(id)) event?.currentTarget.parentElement?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus();
        }}
        onKeyDown={(event) => {
          const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
          if (step === 0) return;
          event.preventDefault();
          const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button[role="radio"]');
          for (let offset = 1; offset < items.length; offset++) {
            const next = (index + items.length + step * offset) % items.length;
            if (choose(items[next]!.id)) { buttons?.[next]?.focus(); break; }
          }
        }}>{label}</button>
    ))}
    {children}
  </div>;
}

/** A visible name above each control, shared between button groups and single fields. */
function Labelled({ id, label, narrow, wide = false, children }: { readonly id?: string; readonly label: string; readonly narrow: boolean; readonly wide?: boolean; readonly children: ReactNode }): ReactElement {
  const style: CSSProperties = {
    display: "flex", flexDirection: "column", gap: 4, minWidth: 0,
    flex: narrow ? (wide ? "1 1 100%" : "0 1 auto") : (wide ? "0 1 200px" : "0 0 auto")
  };
  const name = <span id={id} className="field-label" style={{ fontSize: 13, color: "var(--text-2)" }}>{label}</span>;
  return id === undefined ? <label style={style}>{name}{children}</label> : <div style={style}>{name}{children}</div>;
}
