// The legend of a split Monitor: Lines selects groups, Order by sorts their entries, and the checkbox hides a trace
// without changing the selected set. Each entry has a stroke sample, window counts, and a drill button. Notes name the
// groups left to the table and gaps where the server cut groups. Styling stays in the lazy sheet.
import { useState, type CSSProperties, type ReactElement } from "react";
import { STUDIO_RUN_ANALYTICS_MAX_GROUPS } from "@omega/studio-protocol/client";
import { groupStroke } from "./LineChart.js";
import { MONITOR_ERROR_RANK_MIN_RUNS, MONITOR_SPLIT_LINES, formatCount, type MonitorBy, type MonitorLineMode, type MonitorSplitGroup } from "./monitor-model.js";

export type MonitorSplitOrder = "runs" | "errors" | "name";

export interface SplitLegendProps {
  readonly by: MonitorBy;
  readonly groups: readonly MonitorSplitGroup[];
  /** Groups past the drawn ones, left to the table. */
  readonly more: number;
  readonly hidden: ReadonlySet<string>;
  readonly mode: MonitorLineMode;
  readonly order: MonitorSplitOrder;
  readonly groupsCutBuckets: number;
  readonly narrow?: boolean | undefined;
  /** Open the phone panel on mount when restoring focus after a drill. */
  readonly defaultExpanded?: boolean | undefined;
  readonly onLines: (mode: MonitorLineMode) => void;
  readonly onOrder: (order: MonitorSplitOrder) => void;
  readonly onDraw: (key: string, drawn: boolean) => void;
  readonly onOnly: (key: string) => void;
}

const TOP = `Top ${formatCount(MONITOR_SPLIT_LINES)}`;
const LINE_MODES = ["errors", "runs", "chosen"] as const;
const LINE_LABEL = { errors: `${TOP} by errors`, runs: `${TOP} by runs`, chosen: "Chosen groups" };
const ORDERS: readonly (readonly [MonitorSplitOrder, string])[] = [["errors", "Errors"], ["runs", "Runs"], ["name", "Name"]];
const toolbar: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4, fontSize: 12 };
const note: CSSProperties = { margin: 0, fontSize: 12 };
const TITLE_ID = "monitor-split-title", BODY_ID = "monitor-split-body", HELP_ID = "monitor-split-help", MODEL_NOTE_ID = "monitor-split-model-counts";
const PLURAL: Readonly<Record<MonitorBy, string>> = { entry: "entries", model: "models", status: "statuses" };
const plural = (n: number, one: string) => `${formatCount(n)} ${n === 1 ? one : `${one}s`}`;

export function orderGroups(groups: readonly MonitorSplitGroup[], order: MonitorSplitOrder): readonly MonitorSplitGroup[] {
  const byName = (a: MonitorSplitGroup, b: MonitorSplitGroup) => a.label.localeCompare(b.label, "en") || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return [...groups].sort((a, b) => order === "name" ? byName(a, b)
    : order === "errors" ? b.errors - a.errors || b.runs - a.runs || byName(a, b)
    : b.runs - a.runs || byName(a, b));
}

export function SplitLegend({ by, groups, more, hidden, mode, order, groupsCutBuckets, narrow = false, defaultExpanded = false,
  onLines, onOrder, onDraw, onOnly }: SplitLegendProps): ReactElement {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const open = !narrow || expanded;
  const tall = narrow ? 44 : 28;
  const cutNote = groupsCutBuckets > 0 ? "monitor-split-cut" : undefined;
  const rankScope = cutNote === undefined ? "" : " among returned groups";
  const modelNote = by === "model" ? MODEL_NOTE_ID : undefined;
  const drawnCount = groups.filter((group) => !hidden.has(group.key)).length;
  const pressed = (on: boolean): CSSProperties => on
    ? { minHeight: tall, background: "var(--primary-soft)", borderColor: "var(--primary-line)", color: "var(--primary-ink)" }
    : { minHeight: tall };
  return (
    <section data-testid="monitor-split-legend" aria-labelledby={TITLE_ID}
      style={{ border: "1px solid var(--border)", borderRadius: "var(--radius)", minWidth: 0 }}>
      {narrow && <button id={TITLE_ID} type="button" className="button" data-variant="secondary" data-testid="monitor-split-summary"
        aria-expanded={open} aria-controls={BODY_ID} onClick={() => setExpanded((value) => !value)}
        style={{ width: "100%", minHeight: tall, height: "auto", padding: "6px 12px", border: 0, whiteSpace: "normal", textAlign: "left" }}>
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        {`Lines: ${LINE_LABEL[mode]} · ${formatCount(drawnCount)} of ${formatCount(groups.length)} drawn`}
      </button>}
      <div id={BODY_ID} hidden={!open} style={open ? { display: "grid", gap: 8, padding: "10px 12px" } : undefined}>
        {!narrow && <h3 id={TITLE_ID} style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>{`Lines by ${by}`}</h3>}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
          <div role="group" aria-label="Lines" aria-describedby={cutNote === undefined ? HELP_ID : `${HELP_ID} ${cutNote}`}
            style={{ ...toolbar, minWidth: 0, flex: cutNote === undefined ? undefined : "1 1 620px" }}>
            <span className="muted" aria-hidden="true">Lines</span>
            {LINE_MODES.map((value) => (
              <button key={value} type="button" className="button" data-variant="secondary" data-testid={`monitor-split-lines-${value}`}
                aria-pressed={mode === value} onClick={() => onLines(value)} style={{ ...pressed(mode === value), whiteSpace: "normal" }}>
                {LINE_LABEL[value] + (value === "chosen" ? "" : rankScope)}</button>
            ))}
            <p id={HELP_ID} className="muted" style={{ margin: 0, flexBasis: "100%" }}>
              {`Error ranking: groups with ${formatCount(MONITOR_ERROR_RANK_MIN_RUNS)}+ runs first. Smaller groups fill open spots. `}
              Checkboxes draw or hide chart lines. Filter to this applies to the whole Monitor.</p>
            {cutNote !== undefined && <p id={cutNote} className="muted" data-testid="monitor-split-cut" style={{ margin: 0, flexBasis: "100%" }}>
              {`In ${plural(groupsCutBuckets, "bucket")} the server kept only the ${formatCount(STUDIO_RUN_ANALYTICS_MAX_GROUPS)} groups with the most runs; a line has a gap where its group was not kept.`}</p>}
          </div>
          <div role="group" aria-label="Order the legend by" style={toolbar}>
            <span className="muted" aria-hidden="true">Order by</span>
            {ORDERS.map(([value, label]) => (
              <button key={value} type="button" className="button" data-variant="secondary" data-testid={`monitor-split-sort-${value}`}
                aria-pressed={order === value} onClick={() => onOrder(value)} style={pressed(order === value)}>{label}</button>
            ))}
          </div>
        </div>
        {modelNote !== undefined && <p id={modelNote} className="muted" style={note}>A run that used several models counts under each one.</p>}
        <ul aria-describedby={modelNote} style={{ display: "grid", gap: narrow ? 8 : "4px 16px", margin: 0, padding: 0, listStyle: "none",
          gridTemplateColumns: narrow ? "minmax(0, 1fr)" : "repeat(auto-fit, minmax(min(100%, 420px), 1fr))" }}>
          {orderGroups(groups, order).map((group) => {
            const drawn = !hidden.has(group.key);
            return (
              <li key={group.key} data-split-group={group.key} style={{ display: "grid", alignItems: "center", gap: "0 8px", minWidth: 0,
                gridTemplateColumns: narrow ? "minmax(0, 1fr) max-content" : "minmax(0, 1fr) 8.5rem max-content" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, minHeight: tall, minWidth: 0, cursor: "pointer", opacity: drawn ? 1 : 0.6 }}>
                  <input type="checkbox" data-testid="monitor-split-toggle" checked={drawn} aria-label={`Draw ${group.label}`}
                    onChange={(event) => onDraw(group.key, event.target.checked)} style={{ width: narrow ? 20 : 16, height: narrow ? 20 : 16, margin: 0, flex: "none" }} />
                  <svg width="24" height="8" viewBox="0 0 24 8" aria-hidden="true" focusable="false" style={{ flex: "none" }}>
                    <line x1="1" y1="4" x2="23" y2="4" style={{ ...groupStroke(group.colour), strokeWidth: 2, strokeLinecap: "round" }} />
                  </svg>
                  <span title={group.label} style={{ fontSize: 13, overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }}>{group.label}</span>
                </label>
                <span className="muted" style={{ fontSize: 12, overflowWrap: "anywhere", fontVariantNumeric: "tabular-nums", paddingLeft: narrow ? 56 : 0 }}>
                  {`${plural(group.runs, "run")} · ${plural(group.errors, "error")}`}
                </span>
                <button type="button" className="button" data-variant="secondary" data-testid="monitor-split-only" data-key={group.key}
                  aria-label={`Filter to this: ${group.label} across Monitor`} onClick={() => onOnly(group.key)}
                  style={{ minHeight: tall, fontSize: 12, gridArea: narrow ? "1 / 2 / 3 / 3" : undefined }}>Filter to this</button>
              </li>
            );
          })}
        </ul>
        {mode === "chosen" && <p className="muted" style={note}>Plot groups from the breakdown to build your comparison.</p>}
        {drawnCount < groups.length && <p className="muted" style={note}>Hidden lines still set the chart scales.</p>}
        {more > 0 && mode !== "chosen" && <p className="muted" data-testid="monitor-split-more" style={note}>
          {`${formatCount(groups.length)} ${PLURAL[by]} ${hidden.size > 0 ? "selected" : "drawn"} by ${mode === "errors" ? "error rank" : "run count"}${rankScope}; ` +
            `${formatCount(more)} more ${more === 1 ? "is" : "are"} in the table below.`}</p>}
      </div>
    </section>
  );
}
