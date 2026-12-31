// The Monitor sheet holds the range and chart filters, reports the state of the read, and shows tiles, charts and a
// breakdown table. Caveats stay with the figures they qualify, including when an old answer is shown during a read.
// Readers can drill into one group from the legend or table, then return to the control they started from.

import { Suspense, createElement, lazy, useEffect, useRef, useState, type CSSProperties, type Attributes, type ComponentType, type ReactElement, type ReactNode, type MutableRefObject } from "react";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { STUDIO_RUN_ANALYTICS_MAX_GROUPS } from "@omega/studio-protocol/client";
import { useModalFocus } from "../app/useModalFocus.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import type { RunsDrill, RunsSheetProps } from "../runs/RunsSheet.js";
import { BreakdownTable } from "./BreakdownTable.js";
import { BucketRunActions } from "./BucketRunActions.js";
import { MonitorChartGrid } from "./LineChart.js";
import { MonitorControls } from "./MonitorControls.js";
import {
  MONITOR_SPLIT_LINES, breakdownRows, breakdownTotalRow, chosenGroupColour, defaultMonitorQuery, drillInto, formatCount, formatRate, formatUsd,
  monitorCharts, monitorGroupLabel, monitorNotices, monitorPresetQuery, resetGroupColours, splitGroups, windowSpanWords,
  type MonitorBy, type MonitorChart, type MonitorChosenGroup, type MonitorLatencyPercentile, type MonitorLineMode, type MonitorNotices,
  type MonitorPoint, type MonitorRowColumn, type MonitorRowSort, type MonitorSeries
} from "./monitor-model.js";
import { activeMonitorRange, utcWindowLocalNote, windowHeaderWords, type MonitorQuery, type MonitorRange } from "./monitor-time.js";
import { RUN_LIST_LOADING_NOTE_ID, RUN_LIST_LOADING_REASON, runListDescription } from "./RunListNote.js";
import { orderGroups, SplitLegend, type MonitorSplitOrder } from "./SplitLegend.js";
import { useRunAnalytics } from "./useRunAnalytics.js";

// Its own loader, not app/lazy-chunk.ts: sharing that module with the page would split it into one more first-load chunk.
/** app/lazy-chunk.ts's loader, kept here: the import starts when this module loads, and a chunk that does not load shows nothing. */
function chunkOf<P extends object>(load: () => Promise<ComponentType<P>>): (props: P) => ReactElement {
  let loaded: ComponentType<P> | undefined;
  const nothing = (): ReactElement | null => null;
  const loading = load().then((component) => { loaded = component; return { default: component }; }, () => ({ default: nothing as ComponentType<P> }));
  const Lazy = lazy(() => loading) as unknown as ComponentType<P>;
  return function ChunkComponent(props: P): ReactElement {
    const [atMount] = useState(() => loaded);
    const attributes = props as P & Attributes;
    return atMount !== undefined ? createElement(atMount, attributes) : createElement(Suspense, { fallback: null }, createElement(Lazy, attributes));
  };
}
const RunsSheet = chunkOf<RunsSheetProps>(() => import("../runs/RunsSheet.js").then((module) => module.RunsSheet));
type Window = Omit<StudioRunAnalytics["window"], "zone"> & { readonly zone?: string | undefined };

// Only filter preferences live past a close. A preset rolls forward; Custom keeps its dates.
let monitorSession: { readonly query: MonitorQuery; readonly split: boolean; readonly preset: MonitorRange | undefined } | undefined;
export function resetMonitorSession(): void { monitorSession = undefined; resetGroupColours(); }

const BUCKET_WORDS: Readonly<Record<Window["bucket"], string>> = { "5m": "per 5 minutes", hour: "per hour", day: "per day" };
const GROUP_WORDS: Readonly<Record<MonitorBy, string>> = { entry: "Entry", model: "Model", status: "Status" };
const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`;
const rangeWords = ({ since, until, zone, bucket }: Window) => windowHeaderWords(since, until, zone, bucket);

function spanWords(window: Window, split: boolean, only: string | null): string {
  const group = only !== null ? `only ${only}` : split && window.by !== null ? `split by ${window.by}` : "no split";
  return `${windowSpanWords(window.since, window.until, window.zone, window.bucket)}, ${BUCKET_WORDS[window.bucket]}, ${group}`;
}

const hasNotices = (notices: MonitorNotices) => notices.groupsCutBuckets > 0 || notices.truncated !== null || notices.unreadable > 0;

/** Old figures while new ones load. Only a read that takes a moment dims them: most are done before the eye would see it. */
const dimmed = (loading: boolean): CSSProperties => loading ? { opacity: 0.5, transition: "opacity 120ms ease 200ms" } : { opacity: 1 };

/** Caveats that affect more than one tile or chart. */
function Notices({ notices, dim, tall, goToBreakdown }: {
  readonly notices: MonitorNotices; readonly dim: boolean; readonly tall: CSSProperties; readonly goToBreakdown: () => void;
}): ReactElement {
  return <div role="note" aria-label="About these figures" data-testid="monitor-notices" style={{
    display: "flex", flexDirection: "column", gap: 6, padding: "10px 12px", background: "var(--warning-soft)", color: "var(--text)",
    border: "1px solid var(--warning-line)", borderRadius: "var(--radius)", ...dimmed(dim)
  }}>
    {notices.groupsCutBuckets > 0 && <>
      <p data-testid="monitor-groups-cut" style={{ margin: 0 }}>
        {`The breakdown is incomplete. The server keeps the ${formatCount(STUDIO_RUN_ANALYTICS_MAX_GROUPS)} groups with the most runs per bucket, ` +
          `so smaller groups were left out of ${plural(notices.groupsCutBuckets, "bucket", "buckets")}.`}</p>
      <button type="button" className="button" data-variant="secondary" data-testid="monitor-go-to-breakdown"
        style={{ ...tall, alignSelf: "start" }} onClick={goToBreakdown}>Go to breakdown</button>
    </>}
    {notices.truncated !== null && <p data-testid="monitor-truncated" style={{ margin: 0 }}>
      Only the newest {formatCount(notices.truncated.read)} runs in this window were read, so the earliest buckets are undercounted;
      narrow the range to see all of them.</p>}
    {notices.unreadable > 0 && <p data-testid="monitor-unreadable" style={{ margin: 0 }}>
      {plural(notices.unreadable, "run's", "runs'")} totals could not be read, so {notices.unreadable === 1 ? "it counts" : "they count"} in Runs
      and Error rate but not in Latency, Tokens or Cost.</p>}
  </div>;
}

const statsStyle = (narrow: boolean): CSSProperties => ({ margin: 0, display: "grid", gap: 1,
  gridTemplateColumns: narrow ? "repeat(2, minmax(0, 1fr))" : "repeat(auto-fit, minmax(128px, 1fr))" });
const chartGridStyle = (narrow: boolean): CSSProperties => ({ display: "grid", gap: 16, gridTemplateColumns: narrow
  ? "minmax(0, 1fr)" : "repeat(auto-fill, minmax(min(100%, max(380px, calc(50% - 8px))), 1fr))" });
const secondaryText: CSSProperties = { margin: "2px 0 0", fontSize: 12, fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" };

function Stat({ id, label, children, detail, extra, span = false }: {
  readonly id: string; readonly label: ReactNode; readonly children: ReactNode; readonly detail?: string | undefined;
  readonly extra?: ReactNode; readonly span?: boolean;
}): ReactElement {
  return <div className="ds-metric" data-testid={`monitor-stat-${id}`}
    style={{ padding: "12px 14px", background: "var(--surface)", minWidth: 0, gridColumn: span ? "span 2" : undefined }}>
    <dt className="muted" style={{ fontSize: 12, fontWeight: 500 }}>{label}</dt>
    <dd style={{ margin: "2px 0 0", fontSize: 22, lineHeight: "28px", fontWeight: 600, letterSpacing: "-0.01em", fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" }}>{children}</dd>
    {detail !== undefined && <dd className="muted" data-testid={`monitor-stat-${id}-detail`} style={secondaryText}>{detail}</dd>}
    {extra}
  </div>;
}

function CostStat({ cost, narrow }: { readonly cost: StudioRunAnalytics["total"]["cost"]; readonly narrow: boolean }): ReactElement {
  const [open, setOpen] = useState(false);
  const { shown, exact } = formatUsd(cost.usd);
  const unpriced = cost.unpriced.map((item) => `${item.model}: ${item.reason === "no-price" ? "no price" : "no usage"}`).join(", ");
  const label = <span style={{ display: "flex", alignItems: "center", gap: 4, justifyContent: "space-between" }}>
    Cost <button type="button" className="button" data-variant="secondary" data-testid="monitor-cost-info" aria-label="About cost"
      aria-expanded={open} aria-controls="monitor-cost-details" onClick={() => setOpen(!open)}
      style={{ height: narrow ? 44 : 24, minHeight: narrow ? 44 : 24, width: narrow ? 44 : 24, padding: 0,
        justifyContent: "center", borderRadius: "50%", fontSize: 12 }}>i</button>
  </span>;
  return <Stat id="cost" label={label}
    detail={cost.unpricedCalls > 0 ? plural(cost.unpricedCalls, "unpriced call", "unpriced calls") : undefined}
    extra={<dd id="monitor-cost-details" hidden={!open} className="muted" style={secondaryText}>
      <p style={{ margin: 0 }}>Cost is an estimate in US dollars.{cost.usd === null ? "" : ` Exact sum of priced calls: ${exact}.`}</p>
      {cost.unpricedCalls > 0 && <p data-testid="monitor-unpriced" style={{ margin: 0 }}>
        {`Cost shows priced calls only: ${plural(cost.unpricedCalls, "call", "calls")} unpriced${unpriced === "" ? "" : ` (${unpriced})`}.`}</p>}
    </dd>}>
    {shown}</Stat>;
}

const statDuration = (ms: number | null): string => ms === null ? "—" : ms < 1000 ? `${ms.toFixed(1)} ms` : `${(ms / 1000).toFixed(1)} s`;
const statLabel: CSSProperties = { fontSize: 12, fontWeight: 400 };
function latencyWords(latency: StudioRunAnalytics["total"]["latency"]): ReactNode {
  return <span style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", marginTop: 2 }}>
    {(["p50", "p95", "p99"] as const).map((label) => <span key={label} style={{ display: "flex", flexDirection: "column", whiteSpace: "nowrap" }}>
      <span className="muted" style={statLabel}>{label}</span><span>{statDuration(latency[`${label}Ms`])}</span>
    </span>)}
  </span>;
}

function Placeholder({ narrow }: { readonly narrow: boolean }): ReactElement {
  const bar: CSSProperties = { display: "block", height: 14, width: 64, marginTop: 6, borderRadius: "var(--radius)", background: "var(--border-strong)" };
  return <div data-testid="monitor-placeholder" aria-hidden="true" style={{ display: "grid", gap: 16 }}>
    <dl className="ds-metrics" style={statsStyle(narrow)}>
      {[["runs", "Runs"], ["error-rate", "Error rate"], ["latency", "Latency"], ["tokens", "Tokens"], ["cost", "Cost"]].map(([id, label]) =>
        <Stat key={id} id={id!} label={label} span={id === "latency"}><span style={{ ...bar, marginBottom: 14 }} /></Stat>)}
    </dl>
    <div style={chartGridStyle(narrow)}>
      {[["runs", "Runs"], ["errors", "Error rate"], ["latency", "Latency"], ["tokens", "Tokens"], ["cost", "Cost"], ["feedback", "Feedback"]].map(([id, label]) =>
        <div key={id} data-testid={`monitor-placeholder-${id}`}>
          <span className="muted" style={{ fontSize: 13 }}>{label}</span>
          <div style={{ height: 160, marginTop: 8, border: "1px solid var(--border)", borderRadius: "var(--radius)", background: "var(--surface-2)" }} />
        </div>)}
    </div>
  </div>;
}

/** Which groups the charts use, which traces are hidden, how the legend is ordered, and the group shown alone. */
interface GroupView {
  readonly by: MonitorBy; readonly mode: MonitorLineMode; readonly chosen: readonly MonitorChosenGroup[] | null;
  readonly hidden: readonly string[]; readonly order: MonitorSplitOrder; readonly only: string | null;
}
const defaultGroupView = (by: MonitorBy): GroupView => ({ by, mode: "errors", chosen: null, hidden: [], order: "errors", only: null });
const groupSlots = (groups: readonly MonitorChosenGroup[]): readonly MonitorChosenGroup[] => groups.map(({ key, colour }) => ({ key, colour }));

type OpenRuns = (key: string | null, errorsOnly: boolean, opener?: HTMLButtonElement, bucket?: Pick<MonitorPoint, "start" | "end">) => void;
type DrillSource = "monitor-split-only" | "monitor-row-pick";

function drillStroke(chart: MonitorChart, colour: number): MonitorChart {
  // A group supplies the ink except on charts that distinguish fixed metrics.
  if (chart.series.some((series) => series.fixedColour !== undefined)) return chart;
  const withColour = (series: MonitorSeries) => ({ ...series, colour });
  return { ...chart, series: chart.series.map(withColour),
    ...(chart.panels === undefined ? {} : { panels: chart.panels.map((panel) => ({ ...panel, series: panel.series.map(withColour) })) }) };
}

function Report({ data, whole, by, view, setView, split, enableSplit, missingBuckets, groupsCutBuckets, narrow, showOnly, showAll, onViewRuns, runsOpen, loading, legendOpen, chartEscape }: {
  readonly data: StudioRunAnalytics; readonly whole: StudioRunAnalytics; readonly by: MonitorBy; readonly view: GroupView;
  readonly setView: (next: GroupView) => void; readonly split: boolean; readonly enableSplit: () => void;
  readonly missingBuckets: number; readonly groupsCutBuckets: number;
  readonly narrow: boolean; readonly showOnly: (key: string, source: DrillSource) => void; readonly showAll: () => void;
  readonly onViewRuns: OpenRuns;
  readonly runsOpen: boolean; readonly loading: boolean; readonly legendOpen: boolean;
  readonly chartEscape: MutableRefObject<(() => boolean) | null>;
}): ReactElement {
  const total = data.total;
  const [latencyPercentile, setLatencyPercentile] = useState<MonitorLatencyPercentile>("p95");
  const only = view.only;
  const splitLines = split && only === null;
  const chosen = view.mode === "chosen" ? view.chosen ?? [] : undefined;
  const picked = splitGroups(whole, by, chosen ?? (view.mode === "errors" ? "errors" : "runs"));
  const chosenFallback = splitLines && chosen !== undefined && chosen.length > 0 && picked.groups.length === 0;
  const groups = chosenFallback ? splitGroups(whole, by, "runs") : picked;
  const fallbackToTotals = chosenFallback && groups.groups.length === 0;
  // The table's own order; before a sort is chosen, the rows come by runs.
  const [tableSort, setTableSort] = useState<MonitorRowSort | null>(null);
  const sortBy = (column: MonitorRowColumn, descending?: boolean) => setTableSort({ column,
    descending: descending ?? (tableSort?.column === column ? !tableSort.descending : column !== "name") });
  const hidden = new Set(view.hidden);
  const drawn = groups.groups.filter((group) => !hidden.has(group.key));
  // The chart keys follow the legend's Order by; each group keeps its colour.
  const ordered = orderGroups(groups.groups, view.order);
  const lines = splitLines && !fallbackToTotals
    ? { by, keys: ordered.map((group) => group.key), colours: ordered.map((group) => group.colour), hidden } : undefined;
  const chooseLines = (mode: MonitorLineMode) => {
    if (mode === view.mode) return;
    setView({ ...view, mode, chosen: mode === "chosen" ? view.chosen ?? groupSlots(drawn) : view.chosen, hidden: [] });
  };
  // A row starts with the visible preset lines, not the traces the reader hid. In a chosen set hiding is only visual.
  const selection = lines === undefined ? [] : view.mode === "chosen" && !chosenFallback ? groups.groups : drawn;
  const selectedKeys = new Set(selection.map((group) => group.key));
  const full = selection.length >= MONITOR_SPLIT_LINES;
  const togglePlot = (key: string) => {
    const selected = selectedKeys.has(key);
    if (!selected && full) return;
    const slots = groupSlots(selection);
    const chosen = selected ? slots.filter((group) => group.key !== key) : [...slots, { key, colour: chosenGroupColour(key, slots, groups.colours) }];
    setView({ ...view, mode: "chosen", chosen, only: null,
      hidden: lines !== undefined && view.mode === "chosen" ? view.hidden.filter((item) => item !== key) : [] });
    enableSplit();
  };
  const showStatsScope = lines !== undefined && (view.mode === "chosen" || drawn.length !== groups.groups.length);
  // Every chart has the same buckets, so which one is partial is said once here; each chart shades it.
  const charts = monitorCharts(data, undefined, lines, latencyPercentile);
  const partialNote = charts[0]?.partialNote;
  const colour = only === null ? undefined : chosenGroupColour(only, [], groups.colours);
  const label = only === null ? "" : monitorGroupLabel(only, by);
  return <>
    {only !== null && <div data-testid="monitor-focus" role="region" aria-label={`Showing only ${label}`} style={{
      display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "8px 12px", background: "var(--primary-soft)",
      border: "1px solid var(--primary-line)", borderRadius: "var(--radius)", color: "var(--text)"
    }}>
      <span style={{ flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" }}>
        {`Showing only ${by} ${label}: ${formatCount(total.runs)} of ${plural(whole.total.runs, "run", "runs")}.`}</span>
      <button type="button" className="button" data-testid="monitor-focus-back" style={{ minHeight: narrow ? 44 : 32 }} onClick={showAll}>
        {`Show every ${by}`}</button>
      <button type="button" className="button" data-variant="secondary" data-testid="monitor-focus-runs" style={{ minHeight: narrow ? 44 : 32 }}
        disabled={loading} aria-describedby={runListDescription(loading)} title={loading ? RUN_LIST_LOADING_REASON : undefined}
        onClick={(event) => onViewRuns(only, false, event?.currentTarget)}>
        {total.runs === 0 ? "View runs" : `View ${plural(total.runs, "run", "runs")}`}
      </button>
      {missingBuckets > 0 && <p data-testid="monitor-focus-missing" className="muted" style={{ margin: 0, flexBasis: "100%", fontSize: 12 }}>
        {`In ${plural(missingBuckets, "bucket", "buckets")} the server kept only the groups with the most runs and ${label} was not among them, ` +
          `so ${missingBuckets === 1 ? "that bucket counts" : "those buckets count"} none of its runs.`}</p>}
    </div>}
    {showStatsScope && <p id="monitor-stats-scope" data-testid="monitor-stats-scope" className="muted"
      style={{ margin: "0 0 -8px", fontSize: 13 }}>All runs in this window</p>}
    <dl className="ds-metrics" data-testid="monitor-stats" aria-labelledby={showStatsScope ? "monitor-stats-scope" : undefined} style={statsStyle(narrow)}>
      <Stat id="runs" label="Runs">{formatCount(total.runs)}</Stat>
      <Stat id="error-rate" label="Error rate" detail={total.finished === 0 ? undefined : `${formatCount(total.errors)} of ${plural(total.finished, "finished run", "finished runs")}`}>
        {formatRate(total.errorRate)}</Stat>
      {only !== null
        ? <Stat id="latency" label="Latency" detail="Group percentiles are only available by bucket." span>
          <span style={{ display: "flex", flexDirection: "column" }}><span className="muted" style={statLabel}>Slowest run</span>{statDuration(total.latency.maxMs)}</span>
        </Stat>
        : <Stat id="latency" label="Latency" span>{latencyWords(total.latency)}</Stat>}
      {/* The charts and the table draw input and output; the thinking tokens are the rest of this number. */}
      <Stat id="tokens" label="Tokens" detail={total.tokens.reasoning === 0 ? undefined
        : `${formatCount(total.tokens.input)} input, ${formatCount(total.tokens.output)} output, ${formatCount(total.tokens.reasoning)} thinking`}>{formatCount(total.tokens.total)}</Stat>
      <CostStat cost={total.cost} narrow={narrow} />
    </dl>
    {partialNote !== undefined && <p data-testid="monitor-partial" className="muted" style={{ margin: 0, fontSize: 12 }}>{partialNote}</p>}
    {chosenFallback && <p data-testid="monitor-chosen-fallback" className="muted" style={{ margin: "0 0 -8px", fontSize: 12 }}>
      {groupsCutBuckets > 0 || whole.truncated ? "No chosen groups were returned in this range." : "None of your chosen groups have runs in this range."}
      {fallbackToTotals ? " Showing totals." : ` Showing the top ${MONITOR_SPLIT_LINES} by runs.`}</p>}
    {splitLines && <SplitLegend by={by} groups={groups.groups} more={groups.more} hidden={hidden} mode={view.mode} order={view.order}
      groupsCutBuckets={groupsCutBuckets} narrow={narrow} defaultExpanded={legendOpen} onLines={chooseLines} onOrder={(order) => setView({ ...view, order })}
      onOnly={(key) => showOnly(key, "monitor-split-only")}
      onDraw={(key, on) => setView({ ...view, hidden: on ? view.hidden.filter((item) => item !== key) : [...view.hidden, key] })} />}
    <MonitorChartGrid charts={charts.map(({ partialNote: _said, ...chart }) => ({
      ...(colour === undefined ? chart : drillStroke(chart, colour)), hideShortRangeHint: chosenFallback
    }))}
      bucketKey={whole} narrow={narrow} style={chartGridStyle(narrow)} onLatencyPercentile={setLatencyPercentile} covered={runsOpen}
      bucketActionsDisabled={loading} escapeRef={chartEscape}
      renderBucketActions={(bucket, chart) => {
        const slices = lines === undefined ? undefined : data.buckets.find(({ start }) => start === bucket.start)?.groups;
        const populated = drawn.filter(({ key }) => slices?.some((slice) => slice.key === key && slice.runs > 0));
        return <BucketRunActions narrow={narrow} showErrors={chart === "errors"} by={by} only={only} groups={populated} loading={loading}
          open={(key, errorsOnly, opener) => onViewRuns(key, errorsOnly, opener, bucket)} />;
      }} />
    {/* The note under the table says which rows leave groups out; the notice above points down to it. */}
    <BreakdownTable key={by} rows={breakdownRows(whole)} total={breakdownTotalRow(whole.total)} by={by} groupsCutBuckets={groupsCutBuckets}
      narrow={narrow} onPick={(key) => showOnly(key, "monitor-row-pick")} current={only} sort={tableSort} onSort={sortBy} onViewRuns={onViewRuns}
      runsLoading={loading} plot={{ selected: selectedKeys, full, toggle: togglePlot }} />
  </>;
}

/** `narrow` is whether the page is phone-width, asked once by the Monitor button in the first load and passed down. */
export function MonitorSheet({ close, narrow = false }: { readonly close: () => void; readonly narrow?: boolean }): ReactElement {
  const info = useOptionalConnection()?.connection.info;
  const deployment = info?.server?.name === "omega serve" ? info.deployment?.name : undefined;
  const [query, setQuery] = useState(() => {
    const at = new Date();
    const saved = monitorSession;
    if (saved === undefined) return defaultMonitorQuery(at);
    return saved.preset === undefined ? saved.query : { ...monitorPresetQuery(saved.query, saved.preset, at), bucket: saved.query.bucket };
  });
  const [split, setSplit] = useState(() => monitorSession?.split ?? false);
  useEffect(() => {
    const saved = monitorSession;
    const sameWindow = saved?.query.since === query.since && saved.query.until === query.until && saved.query.zone === query.zone;
    monitorSession = { query, split, preset: sameWindow ? saved.preset : activeMonitorRange(query, new Date())?.id };
  }, [query, split]);
  const [clockComparison, setClockComparison] = useState<{ readonly runs: number; readonly days: boolean } | null>(null);
  const [runs, setRuns] = useState<RunsDrill | null>(null);
  const runsOpener = useRef<HTMLButtonElement>();
  // The comparison and single-group view belong to the breakdown that supplied their keys.
  const [storedView, setView] = useState(() => defaultGroupView(query.by));
  const { load, retry } = useRunAnalytics(query);
  const root = useRef<HTMLDivElement>(null), closeButton = useRef<HTMLButtonElement>(null), statusLine = useRef<HTMLParagraphElement>(null);
  // Retry goes away once pressed; focus moves to the status line, which then says the read is under way, not to the page.
  const readAgain = () => { statusLine.current?.focus(); retry(); };
  const goToBreakdown = () => {
    const note = root.current?.querySelector<HTMLElement>('[data-testid="monitor-table-groups-cut"]');
    if (note === undefined || note === null) return;
    note.tabIndex = -1;
    note.scrollIntoView({ block: "center" });
    note.focus({ preventScroll: true });
  };
  const chartEscape = useRef<(() => boolean) | null>(null);
  useModalFocus(root, () => {
    const cost = root.current?.querySelector<HTMLButtonElement>('[aria-controls="monitor-cost-details"][aria-expanded="true"]');
    if (cost) { cost.click(); cost.focus({ preventScroll: true }); }
    else if (chartEscape.current?.() !== true) close();
  });
  useEffect(() => { closeButton.current?.focus(); }, []);
  const whole = load.kind === "ready" ? load.data : load.kind === "loading" ? load.previous : undefined;
  const by: MonitorBy = whole?.window.by ?? query.by;
  const onViewRuns: OpenRuns = (key, errorsOnly, opener, bucket) => {
    if (load.kind !== "ready") return;
    const { since, until, zone } = load.data.window;
    const from = bucket !== undefined && Date.parse(bucket.start) > Date.parse(since) ? bucket.start : since;
    const to = bucket !== undefined && Date.parse(bucket.end) < Date.parse(until) ? bucket.end : until;
    runsOpener.current = opener;
    opener?.focus({ preventScroll: true });
    const scope = { errorsOnly, since: from, until: to, zone };
    setRuns(key === null ? scope : { ...scope, by, key });
  };
  useEffect(() => {
    if (runs !== null || runsOpener.current === undefined) return;
    const opener = runsOpener.current;
    runsOpener.current = undefined;
    (opener.isConnected && !opener.disabled ? opener : closeButton.current)?.focus({ preventScroll: true });
  }, [runs]);
  const view = storedView.by === by ? storedView : defaultGroupView(by);
  const origin = useRef<DrillSource>("monitor-row-pick");
  const [focusNext, setFocusNext] = useState<{ readonly to: DrillSource | "back"; readonly key: string } | null>(null);
  const showOnly = (key: string, source: DrillSource) => {
    origin.current = source;
    setView({ ...view, only: key });
    setFocusNext({ to: "back", key });
  };
  const showAll = () => {
    if (view.only === null) return;
    setView({ ...view, only: null });
    setFocusNext({ to: origin.current, key: view.only });
  };
  useEffect(() => {
    if (focusNext === null) return;
    const dialog = root.current;
    const groupButton = (testId: DrillSource) => Array.from(dialog?.querySelectorAll<HTMLButtonElement>(`[data-testid="${testId}"]`) ?? [])
      .find((item) => item.dataset["key"] === focusNext.key);
    const target = focusNext.to === "back" ? dialog?.querySelector<HTMLButtonElement>('[data-testid="monitor-focus-back"]')
      : groupButton(focusNext.to) ?? groupButton("monitor-row-pick");
    (target ?? closeButton.current)?.focus();
    setFocusNext(null);
  }, [focusNext]);

  const drilled = whole === undefined || view.only === null ? undefined : drillInto(whole, view.only);
  const data = drilled?.data ?? whole;
  const notices = whole === undefined ? undefined : monitorNotices(whole);
  const groupsCut = notices?.groupsCutBuckets ?? 0;
  const state = load.kind === "ready" && notices?.empty === true ? "empty" : load.kind;
  const loading = load.kind === "loading";
  const range = rangeWords(load.kind === "ready" ? load.data.window : load.query);
  const previousRange = loading && whole !== undefined && notices?.empty === false ? rangeWords(whole.window) : undefined;
  const tall: CSSProperties = { minHeight: narrow ? 44 : 32 };
  const only = view.only === null ? null : monitorGroupLabel(view.only, by);
  const chip = only === null ? undefined : <button type="button" className="button" data-variant="secondary" data-testid="monitor-focus-chip"
    aria-label={`Remove filter: ${GROUP_WORDS[by]}: ${only}`} onClick={showAll}
    style={{ ...tall, height: "auto", minWidth: 0, maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere", textAlign: "left",
      borderRadius: 999, background: "var(--primary-soft)", color: "var(--primary-ink)" }}>
    <span style={{ minWidth: 0 }}>{`${GROUP_WORDS[by]}: ${only}`}</span><span aria-hidden="true">×</span>
  </button>;
  const changeQuery = (next: MonitorQuery) => {
    // A clock change can move preset boundaries. Compare against the answer the reader just saw.
    const moved = next.zone !== query.zone && (next.since !== query.since || next.until !== query.until);
    setClockComparison(moved && load.kind === "ready" ? { runs: load.data.total.runs, days: activeMonitorRange(query, new Date())?.bucket === "day" } : null);
    setQuery(next);
  };
  const changeSplit = (on: boolean) => { if (split !== on) setClockComparison(null); setSplit(on); };
  const delta = load.kind === "ready" && clockComparison !== null ? load.data.total.runs - clockComparison.runs : 0;
  const count = Math.abs(delta), clock = query.zone === undefined ? "UTC" : "your time";
  const clockNote = delta === 0 ? undefined : `${clockComparison?.days === true ? `Days start at midnight in ${clock}` : `Switching to ${clock} shifts the window`}, ` +
    `so this range holds ${formatCount(count)} ${delta > 0 ? "more" : "fewer"} ${count === 1 ? "run" : "runs"} than in ${query.zone === undefined ? "your time" : "UTC"}.`;
  const localWindowNote = load.kind === "ready" ? utcWindowLocalNote(load.data.window.since, load.data.window.until, load.data.window.zone) : undefined;
  const choosePreset = (id: "7d" | "30d") => {
    const next = monitorPresetQuery(query, id, new Date());
    statusLine.current?.focus();
    if (next.since === query.since && next.until === query.until && next.bucket === query.bucket) { setClockComparison(null); retry(); }
    else changeQuery(next);
  };
  // Cover the sheet's padding as well as the report below, so its scope and Close stay visible as it scrolls.
  const inset = narrow ? 16 : 24;
  const head: CSSProperties = { display: "flex", alignItems: "flex-start", gap: 12, position: "sticky", top: -inset, zIndex: 2,
    margin: `-${inset}px -${inset}px 0`, padding: `${inset}px ${inset}px 8px`, flex: "none",
    background: "var(--surface)", borderBottom: "1px solid var(--border)" };
  const status = loading ? (previousRange === undefined ? "Reading run analytics…" : `Loading ${range}. Figures shown: ${previousRange}.`)
    : state === "ready" && data !== undefined ? `Showing ${plural(data.total.runs, "run", "runs")} created ${spanWords(data.window, split, only)}.`
    : state === "empty" ? "No runs in this range." : "";
  const sheet: CSSProperties = narrow
    ? { position: "fixed", inset: 0, width: "100%", maxWidth: "100%", height: "100dvh", borderRadius: 0, padding: 16, overflowY: "auto", overflowX: "hidden", boxSizing: "border-box" }
    : { width: "min(1200px, calc(100vw - 32px))", maxHeight: "calc(100dvh - 32px)", overflowY: "auto", boxSizing: "border-box" };
  // Keep the report and its scroll position, but let only the visible sheet trap focus.
  const monitor = <div className="sheet-backdrop" style={runs === null ? undefined : { visibility: "hidden" }} onClick={close}>
    <div ref={runs === null ? root : undefined} className="sheet" role="dialog" aria-modal="true" aria-labelledby="monitor-title" data-testid="monitor-sheet"
      data-state={state} data-layout={narrow ? "phone" : "wide"} style={sheet}
      onKeyDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
      <div data-testid="monitor-head" style={head}>
        <div style={{ flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" }}>
          <h2 id="monitor-title" className="panel-title" style={{ margin: 0 }}>
            {typeof deployment === "string" && deployment !== "" ? `Monitor · ${deployment}` : "Monitor"}</h2>
          <p data-testid="monitor-subtitle" className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
            {/* On a phone the added words would wrap, and push the page down for as long as the figures load. */}
            {previousRange === undefined ? range : <><span className={narrow ? "sr-only" : undefined}>Figures shown: </span>{previousRange}</>}</p>
        </div>
        <button ref={closeButton} type="button" className="button monitor-close" data-variant="secondary" data-testid="monitor-close" style={{ ...(narrow ? tall : undefined), flex: "none" }}
          onClick={close}>Close</button>
      </div>
      <MonitorControls query={query} onChange={changeQuery} now={() => new Date()} busy={loading} narrow={narrow}
        split={split} onSplit={changeSplit} splitFilter={chip} localWindowNote={localWindowNote} />
      {/* The first read and a clock change are visible here. While new figures load over old ones this line is for screen readers
          alone, as the scope of the answer is: a line that came and went would push the charts down and up again. */}
      <p ref={statusLine} tabIndex={-1} role="status" data-testid="monitor-status"
        className={(loading && previousRange === undefined) || clockNote !== undefined ? undefined : "sr-only"}
        style={(loading && previousRange === undefined) || clockNote !== undefined ? { margin: clockNote === undefined ? 0 : "-12px 0 0" } : undefined}>
        {loading ? <span data-testid="monitor-loading">{status}
          {previousRange !== undefined && <> <span id={RUN_LIST_LOADING_NOTE_ID}>{RUN_LIST_LOADING_REASON}</span></>}
        </span> : clockNote === undefined ? status : <>
          <span className="sr-only">{status} </span>
          <span data-testid="monitor-clock-note" className="muted" style={{ fontSize: 12 }}>{clockNote}</span>
        </>}</p>
      {load.kind === "error" && <div data-testid="monitor-error" role="alert" className="problem" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <span>{load.message}</span>
        <button type="button" className="button" data-variant={load.status === 403 ? "secondary" : "primary"} data-testid="monitor-retry"
          style={tall} onClick={readAgain}>Retry</button>
        {load.detail !== undefined && <details style={{ flexBasis: "100%", fontSize: 13, overflowWrap: "anywhere" }}>
          <summary style={{ cursor: "pointer", minHeight: narrow ? 44 : undefined }}>Details for the owner</summary>
          <p style={{ margin: "4px 0 0" }}>{load.detail}</p>
        </details>}
      </div>}
      {state === "empty" && <div data-testid="monitor-empty" style={{ display: "grid", gap: 8 }}>
        <p style={{ margin: 0 }}>No runs in this range.</p>
        <p className="muted" style={{ margin: 0 }}>Choose a longer range, or run an agent and come back.</p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button type="button" className="button" data-variant="secondary" data-testid="monitor-empty-7d" style={tall}
            onClick={() => choosePreset("7d")}>Show last 7 days</button>
          <button type="button" className="button" data-variant="secondary" data-testid="monitor-empty-30d" style={tall}
            onClick={() => choosePreset("30d")}>Show last 30 days</button>
        </div>
      </div>}
      {loading && whole === undefined && <Placeholder narrow={narrow} />}
      {load.kind !== "error" && notices !== undefined && hasNotices(notices) &&
        <Notices notices={notices} dim={loading} tall={tall} goToBreakdown={goToBreakdown} />}
      {(state === "ready" || state === "loading") && data !== undefined && notices !== undefined && !notices.empty &&
        <div data-testid="monitor-body" aria-busy={loading}
          style={{ display: "flex", flexDirection: "column", gap: 16, minWidth: 0, ...dimmed(loading) }}>
          <Report legendOpen={focusNext?.to === "monitor-split-only"} data={data} whole={whole ?? data} by={by} view={view} setView={setView} split={split} enableSplit={() => changeSplit(true)}
            missingBuckets={drilled?.missingBuckets ?? 0} groupsCutBuckets={groupsCut} narrow={narrow} showOnly={showOnly} showAll={showAll} onViewRuns={onViewRuns}
            runsOpen={runs !== null} loading={loading} chartEscape={chartEscape} />
        </div>}
    </div>
  </div>;
  return <>{monitor}{runs !== null && <RunsSheet close={() => setRuns(null)} drill={runs} readOnly />}</>;
}
