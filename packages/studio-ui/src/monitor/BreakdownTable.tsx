// The Monitor's breakdown table: one row per entry, model or status over the whole window, with runs, errors, error rate,
// the slowest run, tokens, cost and feedback. Cost shows two decimals, the exact figure and how many calls had no price.
// Model rows can share runs. On a phone, the group, sorted figure and actions lead the row, with all metrics in expandable details.
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { STUDIO_RUN_ANALYTICS_MAX_GROUPS } from "@omega/studio-protocol/client";
import {
  MONITOR_SPLIT_LINES, formatCount, formatMs, formatRate, formatUsd, monitorGroupLabel, sortRows,
  type MonitorBy, type MonitorRow, type MonitorRowColumn, type MonitorRowSort
} from "./monitor-model.js";
import { RUN_LIST_LOADING_REASON, runListDescription } from "./RunListNote.js";

export interface BreakdownTableProps {
  readonly rows: readonly MonitorRow[];
  readonly by: MonitorBy;
  readonly groupsCutBuckets: number;
  readonly narrow?: boolean | undefined;
  /** Shows the sheet for one group alone; the group shown alone, if any. */
  readonly onPick?: ((key: string) => void) | undefined;
  readonly current?: string | null | undefined;
  /** The sheet holds the sort; the phone controls can specify a direction explicitly. */
  readonly sort?: MonitorRowSort | null | undefined;
  readonly onSort?: ((column: MonitorRowColumn, descending?: boolean) => void) | undefined;
  readonly total?: MonitorRow | undefined;
  readonly onViewRuns?: ((key: string, errorsOnly: boolean, opener?: HTMLButtonElement) => void) | undefined;
  readonly runsLoading?: boolean;
  readonly plot?: { readonly selected: ReadonlySet<string>; readonly full: boolean; readonly toggle: (key: string) => void } | undefined;
}

const BY_LABEL: Record<MonitorBy, string> = { entry: "Entry", model: "Model", status: "Status" };
const CAPTION_ID = "monitor-table-caption";
const MODEL_NOTE_ID = "monitor-table-model-note";
const LIMIT_NOTE_ID = "monitor-table-plot-limit";
const PAGE_SIZE = 20;
const NUMERIC = [["runs", "Runs"], ["errors", "Errors"], ["errorRate", "Error rate"], ["maxMs", "Max latency"],
  ["tokensIn", "Tokens in"], ["tokensOut", "Tokens out"], ["cost", "Cost"]] as const;
const METRICS = [...NUMERIC, ["feedback", "Feedback"]] as const;

export function BreakdownTable({ rows: given, by, groupsCutBuckets, narrow = false, onPick, current = null, sort = null, onSort,
  total, onViewRuns, runsLoading = false, plot }: BreakdownTableProps): ReactElement {
  const rows = sort === null ? given : sortRows(given, sort);
  const column = sort?.column ?? "runs";
  const descending = sort?.descending ?? true;
  const activeMetric = METRICS.find(([key]) => key === column);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const nextRow = useRef<number | null>(null);
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (nextRow.current === null) return;
    const row = region.current?.querySelectorAll<HTMLElement>("[data-monitor-breakdown-row]")[nextRow.current];
    (row?.querySelector<HTMLElement>("button, summary") ?? row)?.focus();
    nextRow.current = null;
  }, [limit]);
  const visible = rows.slice(0, limit);
  const more = Math.min(PAGE_SIZE, rows.length - visible.length);
  const tall = narrow ? 44 : undefined;
  const cell: CSSProperties = { padding: "8px 12px", borderBottom: "1px solid var(--border)", verticalAlign: "top", textAlign: "left" };
  const number: CSSProperties = { ...cell, textAlign: "right", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" };
  const wrap = by === "model" ? { wordBreak: "normal", overflowWrap: "normal" } as const : { overflowWrap: "anywhere" } as const;
  const first: CSSProperties = { ...cell, ...wrap, position: "sticky", left: 0, zIndex: 1, background: "var(--surface)", minWidth: "7em", maxWidth: 240 };
  const head: CSSProperties = { position: "sticky", top: 0, zIndex: 2, background: "var(--ds-bg-subtle, var(--surface-2))", color: "var(--text-2)",
    fontSize: 12, fontWeight: 500, whiteSpace: "nowrap", verticalAlign: "middle", borderBottom: "1px solid var(--border)" };
  const compact: CSSProperties = { padding: "8px 12px", borderBottom: "1px solid var(--border)", minWidth: 0, scrollMarginTop: 80 };
  const inline: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0 12px", minWidth: 0 };
  const describedBy = by === "model" ? MODEL_NOTE_ID : undefined;
  const header = (column: MonitorRowColumn, name: string, style: CSSProperties, hint?: string) => {
    const on = sort?.column === column;
    return <th key={column} scope="col" aria-sort={on ? (sort.descending ? "descending" : "ascending") : undefined} style={style} title={hint}>
      {onSort === undefined ? name : <button type="button" className="link-button" data-testid={`monitor-table-sort-${column}`}
        aria-label={hint === undefined ? undefined : `${name}: ${hint}`} onClick={() => onSort(column)}
        style={{ font: "inherit", color: "inherit", whiteSpace: "nowrap", textAlign: style.textAlign }}>
        {name}<span aria-hidden="true">{on ? (sort.descending ? " ↓" : " ↑") : ""}</span>
      </button>}
    </th>;
  };
  const cells = (row: MonitorRow, errors: ReactElement | string) => {
    const values = metrics(row, errors);
    return METRICS.map(([key]) => <td key={key} style={key === "feedback" ? { ...cell, whiteSpace: "nowrap" } : number}>{values[key]}</td>);
  };
  const disabledStyle = runsLoading ? { color: "var(--muted)", textDecoration: "none", cursor: "progress" } : undefined;
  const loadingReason = runsLoading ? RUN_LIST_LOADING_REASON : undefined;
  const loadingDescription = runListDescription(runsLoading);
  const rowParts = (row: MonitorRow) => {
    const label = monitorGroupLabel(row.key, by);
    const count = formatCount(row.errors);
    const errorWords = `${count} ${row.errors === 1 ? "error" : "errors"}`;
    const selected = plot?.selected.has(row.key) ?? false;
    const blocked = plot?.full === true && !selected;
    const plotWords = selected ? "Plotted" : "Plot";
    const active = row.key === current;
    const group = onPick === undefined ? groupName(row.key, by) : (
      <button type="button" className="link-button" data-testid="monitor-row-pick" data-key={row.key} aria-label={`Show only ${label}`}
        onClick={() => onPick(row.key)} style={{ minHeight: tall, maxWidth: "100%", textAlign: "left", font: "inherit", ...wrap }}>
        {groupName(row.key, by)}
      </button>
    );
    const errors = onViewRuns !== undefined && row.errors > 0 ? (
      <button type="button" className="link-button" data-testid="monitor-row-errors" disabled={runsLoading}
        aria-label={`View ${errorWords} for ${label}`} aria-describedby={loadingDescription} title={loadingReason}
        style={{ font: "inherit", minHeight: tall, minWidth: tall, ...disabledStyle }}
        onClick={(event) => onViewRuns(row.key, true, event?.currentTarget)}>{narrow && column !== "errors" ? `View ${errorWords}` : count}</button>) : count;
    const viewRuns = onViewRuns !== undefined && (
      <button type="button" className="link-button" data-testid="monitor-row-runs" disabled={runsLoading}
        aria-label={`View runs for ${label}`} aria-describedby={loadingDescription} title={loadingReason} style={{ minHeight: tall, ...disabledStyle }}
        onClick={(event) => onViewRuns(row.key, false, event?.currentTarget)}>View runs</button>);
    const plotButton = plot !== undefined && <button type="button" className="button" data-variant="secondary" data-testid="monitor-row-plot" data-key={row.key}
      aria-label={`${plotWords} ${label}`} aria-pressed={selected} aria-disabled={blocked || undefined} aria-describedby={blocked ? LIMIT_NOTE_ID : undefined}
      onClick={() => { if (!blocked) plot.toggle(row.key); }} style={{ minHeight: tall, minWidth: tall, padding: "0 8px", fontSize: 13,
        ...(selected ? { background: "var(--primary-soft)", borderColor: "var(--primary-line)", color: "var(--primary-ink)" }
          : blocked ? { color: "var(--muted)", cursor: "not-allowed" } : undefined) }}>{plotWords}</button>;
    return { label, active, group, errors, viewRuns, plotButton };
  };
  const mobileSort: readonly (readonly [MonitorRowColumn, string])[] = [["name", BY_LABEL[by]], ...METRICS];
  const limitNotice = plot?.full === true && rows.some((row) => !plot.selected.has(row.key));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <h3 id={CAPTION_ID} style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>{`Breakdown by ${by}`}</h3>
      {limitNotice && <p className="muted" id={LIMIT_NOTE_ID} data-testid={LIMIT_NOTE_ID} style={{ margin: 0, fontSize: 13 }}>
        {`Compare up to ${formatCount(MONITOR_SPLIT_LINES)} groups. Remove a plotted group to add another.`}</p>}
      {narrow && onSort !== undefined && rows.length > 0 && <div style={inline}>
        <label style={{ ...inline, fontSize: 13 }}>
          <span className="muted">Sort by</span>
          <select data-testid="monitor-table-phone-sort" value={column} onChange={(event) => {
            const next = mobileSort.find(([key]) => key === event.target.value)?.[0];
            if (next !== undefined) onSort(next, next !== "name");
          }} style={{ minHeight: tall, maxWidth: "100%", padding: "0 8px", border: "1px solid var(--border-strong)",
            borderRadius: "var(--radius)", background: "var(--surface)" }}>
            {mobileSort.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <button type="button" className="button" data-variant="secondary" data-testid="monitor-table-phone-direction"
          aria-label={descending ? "Descending. Switch to ascending" : "Ascending. Switch to descending"}
          style={{ minHeight: tall }} onClick={() => onSort(column, !descending)}>{descending ? "Descending" : "Ascending"}</button>
      </div>}
      {narrow ? <div ref={region} data-testid="monitor-table" role="region" aria-labelledby={CAPTION_ID} aria-describedby={describedBy}
        style={{ border: "1px solid var(--border)", borderRadius: "var(--radius)", fontSize: 14, minWidth: 0 }}>
        {rows.length === 0 ? <p className="muted" style={{ margin: 0, padding: "8px 12px" }}>No runs in this range</p>
          : <ul role="list" style={{ listStyle: "none", padding: 0, margin: 0 }}>
            {visible.map((row) => {
              const { label, active, group, errors, viewRuns, plotButton } = rowParts(row);
              const values = metrics(row, errors);
              return <li key={row.key} data-monitor-breakdown-row="" tabIndex={-1} aria-current={active ? "true" : undefined}
                style={{ ...compact, background: active ? "var(--primary-soft)" : undefined }}>
                <div style={inline}>
                  <span style={{ ...wrap, flex: "1 1 6rem", minWidth: 0, fontWeight: 500 }}>{group}</span>
                  {activeMetric !== undefined && <span style={{ fontSize: 13, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", textAlign: "right",
                    maxWidth: "100%", ...(activeMetric[0] === "errors" ? {} : { overflow: "hidden", textOverflow: "ellipsis" }) }}>
                    {activeMetric[0] === "feedback" ? `Feedback scores ${formatCount(row.feedback.reduce((count, item) => count + item.count, 0))}`
                      : activeMetric[0] === "cost" ? `Priced cost ${formatUsd(row.costUsd).shown}`
                      : <>{activeMetric[1]} {activeMetric[0] === "errorRate" ? errorRate(row, true) : values[activeMetric[0]]}</>}
                  </span>}
                  {viewRuns}{plotButton}
                </div>
                <MetricsDisclosure name={label} values={{ ...values, errors: formatCount(row.errors) }}
                  errorDrill={column !== "errors" && typeof errors !== "string" ? errors : undefined} />
              </li>;
            })}
          </ul>}
        {total !== undefined && <div style={{ ...compact, borderBottom: 0, background: "var(--surface-2)" }}>
          <strong>Total</strong><MetricsDisclosure name="total" values={metrics(total, formatCount(total.errors))} />
        </div>}
      </div> : <div ref={region} className="monitor-table-box" data-testid="monitor-table" tabIndex={0} role="region" aria-label={`Breakdown by ${by}`}
        style={{ overflowX: "auto", overflowY: "auto", maxWidth: "100%", maxHeight: "min(440px, 60dvh)", isolation: "isolate", scrollPaddingTop: 37,
          border: "1px solid var(--border)", borderRadius: "var(--radius)" }}>
        <table aria-labelledby={CAPTION_ID} aria-describedby={describedBy} style={{ width: "100%", borderSpacing: 0, fontSize: 13 }}>
          <thead>
            <tr>
              {header("name", BY_LABEL[by], { ...first, ...head, zIndex: 3 })}
              {NUMERIC.map(([key, name]) => header(key, name, { ...number, ...head }, name === "Max latency" ? "Slowest run in the window" : undefined))}
              {header("feedback", "Feedback", { ...cell, ...head }, "Sort by score count")}
              {onViewRuns !== undefined && <th scope="col" style={{ ...cell, ...head }}>Run list</th>}
              {plot !== undefined && <th scope="col" style={{ ...cell, ...head }}>Plot</th>}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0
              ? <tr><td colSpan={9 + Number(onViewRuns !== undefined) + Number(plot !== undefined)} className="muted" style={cell}>No runs in this range</td></tr>
              : visible.map((row) => {
                const { active, group, errors, viewRuns, plotButton } = rowParts(row);
                const background = active ? "var(--primary-soft)" : undefined;
                return <tr key={row.key} data-monitor-breakdown-row="" tabIndex={-1} aria-current={active ? "true" : undefined} style={active ? { background } : undefined}>
                  <th scope="row" style={{ ...first, fontWeight: 500, background: background ?? first.background }}>{group}</th>
                  {cells(row, errors)}
                  {onViewRuns !== undefined && <td style={{ ...cell, whiteSpace: "nowrap" }}>{viewRuns}</td>}
                  {plot !== undefined && <td style={cell}>{plotButton}</td>}
                </tr>;
              })}
          </tbody>
          {total !== undefined && <tfoot><tr style={{ fontWeight: 600 }}>
            <th scope="row" style={first}>Total</th>
            {cells(total, formatCount(total.errors))}
            {onViewRuns !== undefined && <td style={cell} />}
            {plot !== undefined && <td style={cell} />}
          </tr></tfoot>}
        </table>
      </div>}
      {more > 0 && <button type="button" className="button" data-variant="secondary" data-testid="monitor-table-more"
        style={{ alignSelf: "start", minHeight: tall }} onClick={() => { nextRow.current = visible.length; setLimit(limit + PAGE_SIZE); }}>
        {`Show ${more} more`}
      </button>}
      {onPick !== undefined && rows.length > 0 && (
        <p className="muted" data-testid="monitor-table-pick-hint" style={{ margin: 0, fontSize: 13 }}>{`Choose ${by === "entry" ? "an" : "a"} ${by} to show the charts and totals for it alone.`}</p>
      )}
      {by === "model" && (
        <p id={MODEL_NOTE_ID} className="muted" data-testid="monitor-table-model-note" style={{ margin: 0, fontSize: 13 }}>
          {"A run that used more than one model is counted under each, with only that model's tokens and cost, " +
            "so the rows can add up to more runs than the total."}
        </p>
      )}
      {groupsCutBuckets > 0 && (
        <p className="muted" data-testid="monitor-table-groups-cut" style={{ margin: 0, fontSize: 13 }}>
          {`The server keeps the ${formatCount(STUDIO_RUN_ANALYTICS_MAX_GROUPS)} groups with the most runs in each bucket; ${formatCount(groupsCutBuckets)} ${groupsCutBuckets === 1 ? "bucket" : "buckets"} had more, ` +
            "so these rows leave some groups out."}
        </p>
      )}
    </div>
  );
}

function metrics(row: MonitorRow, errors: ReactElement | string) {
  return {
    runs: formatCount(row.runs), errors, errorRate: errorRate(row), maxMs: formatMs(row.maxMs),
    tokensIn: formatCount(row.tokensIn), tokensOut: formatCount(row.tokensOut), cost: cost(row), feedback: feedback(row)
  };
}

function MetricsDisclosure({ name, values, errorDrill }: {
  name: string; values: ReturnType<typeof metrics>; errorDrill?: ReactElement | undefined;
}): ReactElement {
  const [open, setOpen] = useState(false);
  return <>
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary tabIndex={0} aria-label={`Metrics for ${name}`} style={{ minHeight: 44, padding: "11px 0", boxSizing: "border-box", cursor: "pointer" }}>Metrics</summary>
      <dl style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 2fr)", alignItems: "baseline", gap: "6px 12px",
        margin: "0 0 8px", overflowWrap: "anywhere" }}>
        {METRICS.map(([key, label]) => <Fragment key={key}>
          <dt className="muted">{label}</dt><dd style={{ margin: 0, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{values[key]}</dd>
        </Fragment>)}
      </dl>
    </details>
    {/* Keep the drill beside the disclosure so modal focus skips closed content. */}
    {errorDrill !== undefined && <div hidden={!open} style={{ textAlign: "right" }}>{errorDrill}</div>}
  </>;
}

/** A placeholder key in words, muted, with the key the server sent as its title; any other key as sent. */
function groupName(key: string, by: MonitorBy): ReactElement | string {
  const label = monitorGroupLabel(key, by);
  if (label !== key) return <span className="muted" title={key}>{label}</span>;
  if (by !== "model") return key;
  return <span title={key}>{key.split(/(?<=[:/])/u).map((part, at) => (
    <Fragment key={at}>{at > 0 && <wbr />}<span style={{ whiteSpace: "nowrap", display: "inline-block", maxWidth: "100%",
      overflow: "hidden", textOverflow: "ellipsis", verticalAlign: "top" }}>{part}</span></Fragment>
  ))}</span>;
}

function errorRate(row: MonitorRow, compact = false): ReactElement {
  if (row.errorRate === null) return <>—<span className="sr-only"> (no finished runs)</span></>;
  const rate = formatRate(row.errorRate), sample = `${formatCount(row.errors)} of ${formatCount(row.finished)}`;
  return compact ? <>{`${rate} · ${sample}`}<span className="sr-only">{row.finished === 1 ? " finished run" : " finished runs"}</span></>
    : <>{rate} <span className="muted" style={{ display: "block", fontSize: 12 }}>{`(${sample})`}</span></>;
}

function cost(row: MonitorRow): ReactElement {
  const usd = formatUsd(row.costUsd);
  return (
    <>
      {row.costUsd === null ? usd.shown : <><span title={usd.exact}>{usd.shown}</span><span className="sr-only">{` (exact ${usd.exact})`}</span></>}
      {row.unpricedCalls > 0 && <span className="muted" style={{ display: "block", fontSize: 12 }}>{`+${formatCount(row.unpricedCalls)} unpriced`}</span>}
    </>
  );
}

function feedback(row: MonitorRow): ReactElement | string {
  if (row.feedback.length === 0) return "—";
  return <>{row.feedback.map((item) => <span key={item.key} style={{ display: "block" }}>{`${item.key} ${item.mean.toFixed(2)} (${formatCount(item.count)})`}</span>)}</>;
}
