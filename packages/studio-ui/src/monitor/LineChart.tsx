// Inline SVG marks and HTML labels share one plot box. The chart grid keeps one tab stop and one bucket for all plots.
import { studioZoneParts } from "@omega/studio-protocol/zone";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type MutableRefObject, type ReactElement } from "react";
import {
  MONITOR_LATENCY_PERCENTILES, bucketReaderWords, bucketTickWords, chartScale,
  type ChartScale, type MonitorChart, type MonitorLatencyPercentile, type MonitorPoint, type MonitorSeries
} from "./monitor-model.js";
import { bucketIntervalWords } from "./monitor-time.js";

interface PlotNavigation {
  readonly tabStop: string;
  readonly tooltip: string | null;
  readonly focus: (plot: string) => void;
  readonly point: (plot: string | null) => void;
  readonly held: boolean;
  readonly sheetEscape: boolean;
}
type RenderBucketActions = (point: MonitorPoint, chart: MonitorChart["id"]) => ReactElement;
type ChartWithOptions = MonitorChart & { readonly hideShortRangeHint?: boolean };
interface LineChartProps {
  readonly chart: ChartWithOptions;
  readonly height?: number;
  readonly narrow?: boolean;
  readonly zone?: string | undefined;
  readonly at?: number | null;
  readonly onAt?: (at: number | null, hold?: boolean) => void;
  readonly navigation?: PlotNavigation;
  readonly renderBucketActions?: RenderBucketActions | undefined;
  readonly onLatencyPercentile?: ((value: MonitorLatencyPercentile) => void) | undefined;
}

const WIDTH = 1000;
const HEIGHT = 100;
const LABEL_COLUMN = "80px minmax(0, 1fr)";
const PLOT = "[data-monitor-plot]";
const COLOURS = ["var(--ds-data-1, #7857fc)", "var(--ds-data-2, #2563eb)", "var(--ds-data-3, #0d9488)", "var(--ds-data-4, #d97706)"];
// Up to ten stable slots across the two Top 5 sets. Each pairs a Future AGI DS v0.2.5 data token with its own dash.
const GROUP_COLOURS = [
  "var(--ds-data-1, #7857fc)", "var(--ds-data-2, #2563eb)", "var(--ds-data-3, #0d9488)", "var(--ds-data-4, #d97706)",
  "var(--ds-data-5, #db2777)", "var(--ds-data-6, #ea580c)", "var(--ds-data-7, #65a30d)", "var(--ds-data-brand-3, #ef4444)",
  "var(--ds-data-brand-2, #22c55e)", "var(--ds-data-8, #71717a)"
];
const DASHES = ["none", "8 4", "2 4", "10 4 2 4", "14 6", "4 6 4 10", "2 8", "12 4 4 4", "6 2 2 6", "5 5 1 5"];
function strokeAt(index: number, colours: readonly string[]) {
  return { stroke: colours[index] ?? "var(--text-2, #52525b)", strokeDasharray: DASHES[index % DASHES.length]! };
}
export const groupStroke = (index: number) => strokeAt(index, GROUP_COLOURS);
const seriesStroke = (series: MonitorSeries, index: number, split?: boolean) => series.colour !== undefined || split === true
  ? groupStroke(series.colour ?? index) : strokeAt(series.fixedColour ?? index, COLOURS);
export const MONITOR_CHART_HINT = "Point at or tap a chart, or use the arrow keys: up and down for charts, left and right for buckets.";

const finite = (value: number | null): value is number => value !== null && Number.isFinite(value);
const round = (value: number) => Math.round(value * 100) / 100;
const partial = (point: MonitorPoint | undefined) => point?.partial === true;
const tickText: CSSProperties = { fontSize: 11, lineHeight: "14px", color: "var(--muted)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" };

/** 0 at the bottom of the domain, 1 at the top, computed in halves so huge spans stay finite. */
function share(value: number, scale: ChartScale): number {
  const t = (value / 2 - scale.low / 2) / (scale.high / 2 - scale.low / 2);
  return Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
}

function tickIndexes(points: readonly MonitorPoint[], zone: string | undefined, daily: boolean, limit: number): readonly number[] {
  if (points.length <= 1) return points.map((_point, index) => index);
  const clockMinutes = points.map(({ start }) => {
    const ms = Date.parse(start);
    if (!Number.isFinite(ms)) return NaN;
    const { hour, minute, second } = studioZoneParts(ms, zone);
    return hour * 60 + minute + second / 60;
  });
  for (const step of daily ? [1] : [1440, 360, 60, 30, 15, 5]) {
    const roundStarts = clockMinutes.flatMap((minute, index) => daily || minute % step === 0 ? [index] : []);
    if (roundStarts.length < 2) continue;
    const first = roundStarts[0]!, last = roundStarts.at(-1)!;
    if (last - first < (points.length - 1) * (limit === 2 ? 0.6 : 0.5)) continue;
    if (limit === 2 || roundStarts.length === 2) return [first, last];
    const middle = (first + last) / 2;
    const nearest = roundStarts.slice(1, -1).reduce((a, b) => Math.abs(a - middle) <= Math.abs(b - middle) ? a : b);
    return Math.min(nearest - first, last - nearest) < (points.length - 1) / 4 ? [first, last] : [first, nearest, last];
  }
  const firstRound = clockMinutes.findIndex((minute) => minute % 5 === 0);
  return [Math.max(0, firstRound)];
}

function Swatch({ ink, width = 22 }: { readonly ink: ReturnType<typeof seriesStroke>; readonly width?: number }): ReactElement {
  return <svg width={width} height="8" viewBox={`0 0 ${width} 8`} aria-hidden="true" focusable="false" style={{ flex: "none" }}>
    <line x1="1" x2={width - 1} y1="4" y2="4" style={{ ...ink, strokeWidth: 2, strokeLinecap: "round" }} />
  </svg>;
}

export function MonitorChartGrid({ charts, bucketKey = charts, narrow = false, style, onLatencyPercentile, renderBucketActions,
  bucketActionsDisabled = false, covered = false, escapeRef }: {
  readonly charts: readonly ChartWithOptions[];
  readonly bucketKey?: object;
  readonly escapeRef?: MutableRefObject<(() => boolean) | null> | undefined;
  readonly renderBucketActions?: RenderBucketActions | undefined;
  readonly bucketActionsDisabled?: boolean;
  readonly covered?: boolean;
  readonly narrow?: boolean;
  readonly style?: CSSProperties;
  readonly onLatencyPercentile?: ((value: MonitorLatencyPercentile) => void) | undefined;
}): ReactElement {
  const [crosshair, setCrosshair] = useState<{ readonly key: object; readonly at: number; readonly held: boolean } | null>(null);
  const selection = crosshair?.key === bucketKey ? crosshair : null;
  const held = selection?.held ? selection : null;
  const grid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (narrow && held !== null) grid.current?.querySelector<HTMLElement>("[data-held-actions]")?.scrollIntoView?.({ block: "nearest" });
  }, [held, narrow]);
  const onAt = (next: number | null, hold = false) => {
    const lock = hold && renderBucketActions !== undefined;
    setCrosshair((prior) => next === null ? null : !lock && prior?.key === bucketKey && prior.at === next && !prior.held
      ? prior : { key: bucketKey, at: next, held: lock });
  };
  const [tabStop, setTabStop] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [pointed, setPointed] = useState<string | null>(null);
  const plotIds = charts.flatMap((chart) => chart.panels?.length
    ? chart.panels.map((_panel, index) => `${chart.id}-${index + 1}`) : [chart.id]);
  const navigation = {
    tabStop: tabStop !== null && plotIds.includes(tabStop) ? tabStop : plotIds[0] ?? "",
    tooltip: pointed ?? focused,
    focus: (plot: string) => { setTabStop(plot); setFocused(plot); setPointed(null); },
    point: (plot: string | null) => { if (!covered) { setPointed(plot); if (plot === null && focused === null && held === null) onAt(null); } },
    held: held !== null,
    sheetEscape: escapeRef !== undefined
  };
  useEffect(() => {
    if (escapeRef === undefined) return;
    escapeRef.current = () => {
      const active = document.activeElement;
      const plot = grid.current?.querySelector<HTMLElement>(`[data-testid="monitor-plot-${navigation.tabStop}"]`);
      if (held !== null) {
        // The held actions disappear on release; their focused button needs a place to go.
        if (active?.closest("[data-held-actions]")) plot?.focus();
        onAt(null);
        setPointed(null);
        if (!grid.current?.contains(active)) setFocused(null);
        return true;
      }
      if (!plot || active?.matches(PLOT)) return false;
      plot.focus();
      onAt(null);
      return true;
    };
    return () => { escapeRef.current = null; };
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(PLOT)) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const plots = [...event.currentTarget.querySelectorAll<HTMLDivElement>(PLOT)];
    plots[plots.indexOf(event.target as HTMLDivElement) + step]?.focus();
  };
  return <>
    <div ref={grid} data-testid="monitor-charts" role="group" aria-label="Monitor charts" aria-describedby="monitor-chart-hint" style={style}
      onKeyDown={onKeyDown} onBlur={(event) => {
        // Runs and held buckets keep their selection when focus leaves the grid.
        if (covered || event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setPointed(null);
        if (held === null) { setFocused(null); onAt(null); }
      }}>
      {charts.map((chart) => <LineChart key={chart.id} chart={chart} at={selection?.at ?? null} onAt={onAt} narrow={narrow}
        navigation={navigation} onLatencyPercentile={onLatencyPercentile} renderBucketActions={renderBucketActions} />)}
    </div>
    <p id="monitor-chart-hint" className="muted" style={{ margin: 0, fontSize: 12 }}>{MONITOR_CHART_HINT}
      {renderBucketActions !== undefined && !bucketActionsDisabled && " Click, tap, or press Enter or Space to hold a bucket. Tab to its actions."}
      {charts.some((chart) => chart.latencyPercentile !== undefined) && " On Latency, press L to pick a percentile."}
      {escapeRef !== undefined && " Escape clears a hold or returns to a chart. Escape on a chart without a hold closes Monitor."}</p>
  </>;
}

export function LineChart({ chart, height = 160, narrow = false, zone = chart.zone, at = null, onAt, navigation, onLatencyPercentile, renderBucketActions }: LineChartProps): ReactElement {
  const titleId = `monitor-${chart.id}-title`;
  const summaryId = `monitor-${chart.id}-summary`;
  const picker = useRef<HTMLDivElement>(null);
  const latencyPlot = useRef<HTMLDivElement>(null);
  const [pickerFocus, setPickerFocus] = useState<MonitorLatencyPercentile | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [pointed, setPointed] = useState<string | null>(null);
  const pressed = useRef(false);
  const exactWords = chart.exact ?? chart.format;
  const axisWords = chart.formatAxis ?? chart.format;
  const bucketWords = (point: MonitorPoint) => bucketReaderWords(point.start, point.end, zone, chart.bucket);
  const plotReadout = navigation === undefined ? pointed ?? focused : navigation.tooltip;

  const buckets = useMemo(() => chart.series.find((series) => series.points.length > 0)?.points
    ?? chart.readout?.map(({ start, end, partial }) => ({ start, end, partial, value: null })) ?? [], [chart.series, chart.readout]);
  const daily = chart.bucket === "day" || chart.bucket === undefined && buckets.length > 0 && Date.parse(buckets[0]!.end) - Date.parse(buckets[0]!.start) >= 22 * 3_600_000;
  const ticks = useMemo(() => tickIndexes(buckets, zone, daily, narrow ? 2 : 3), [buckets, zone, daily, narrow]);
  const count = buckets.length;
  const band = WIDTH / Math.max(1, count);
  const xOf = (index: number) => round(band * (index + 0.5));
  const dense = count > 48;
  const short = count > 0 && count < 3;
  const volume = chart.id === "runs" || chart.id === "tokens";
  const hasBar = (value: number | null): value is number => finite(value) && (!volume || value !== 0);
  const hasValue = (drawn: readonly MonitorSeries[], index: number) => drawn.some((series) => {
    const value = series.points[index]?.value ?? null;
    return finite(value) && (!volume || value > 0);
  });
  const sparse = volume && buckets.filter((_bucket, index) => hasValue(chart.series, index)).length * 2 < count;
  const bars = short || volume && (dense || sparse);
  const chosen = at !== null && at >= 0 && at < count ? at : null;
  const readout = chosen === null ? undefined : chart.readout?.[chosen];
  const chosenPoint = chosen === null ? undefined : buckets[chosen];
  const newest = (drawn: readonly MonitorSeries[]) => {
    for (let index = count - 1; index >= 0; index--) if (hasValue(drawn, index)) return index;
    return count - 1;
  };
  const move = (next: number | null, hold?: boolean) => onAt?.(next === null || count === 0 ? null : Math.min(count - 1, Math.max(0, next)), hold);
  const held = chosen !== null && navigation?.held === true;
  const pickable = chart.latencyPercentile !== undefined && onLatencyPercentile !== undefined;
  const localEscape = navigation?.sheetEscape !== true;
  const canClearBucket = localEscape && at !== null && onAt !== undefined;
  const dismissReadout = (event: KeyboardEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    move(null);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, drawn: readonly MonitorSeries[], id: string) => {
    if (event.key === "Escape" && canClearBucket) {
      dismissReadout(event);
      return;
    }
    if (event.key.toLowerCase() === "l" && !event.altKey && !event.ctrlKey && !event.metaKey && picker.current !== null) {
      event.preventDefault();
      picker.current.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
      return;
    }
    if (count === 0) return;
    if (renderBucketActions !== undefined && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      if (event.repeat) return;
      move(held ? null : chosen ?? newest(drawn), true);
    } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") move(chosen === null ? newest(drawn) : chosen + (event.key === "ArrowRight" ? 1 : -1));
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(count - 1);
    else return;
    if (navigation !== undefined) navigation.focus(id);
    else setPointed(null);
    event.preventDefault();
  };
  const focusPlot = (plot: HTMLDivElement) => {
    pressed.current = true;
    plot.focus({ preventScroll: true });
    pressed.current = false;
  };
  const onPointer = (event: MouseEvent<HTMLDivElement>, id: string, hold?: boolean) => {
    if (count === 0) return;
    const box = event.currentTarget.getBoundingClientRect();
    const fraction = box.width > 0 ? (event.clientX - box.left) / box.width : 0;
    if (navigation !== undefined) navigation.point(id);
    else setPointed(id);
    move(Math.floor(fraction * count), hold);
  };
  const clearPointer = () => {
    pressed.current = false;
    if (navigation !== undefined) navigation.point(null);
    else { setPointed(null); if (focused === null) move(null); }
  };

  const drawPlot = (drawn: readonly MonitorSeries[], given: ChartScale | undefined, suffix: string, plotHeight: number, name: string, panelKey?: string): ReactElement => {
    const id = chart.id + suffix, readoutId = `monitor-${id}-readout`;
    const values = drawn.flatMap((series) => series.points.map((point) => point.value).filter(finite));
    const empty = values.length === 0;
    const scale = given ?? chartScale(values);
    const yOf = (value: number) => round(HEIGHT - share(value, scale) * HEIGHT);
    // A comparison supplies the scale for its selected groups, even if every trace is hidden.
    const showScale = !empty || (chart.split === true && given !== undefined);
    const yTicks = showScale ? scale.ticks : [0];
    const latencyTraces = chart.id === "latency" && !chart.split && drawn.length > 1;
    const traces = latencyTraces ? [...drawn].reverse() : drawn;
    const separateTies = latencyTraces || chart.split === true;
    const inkFor = (series: MonitorSeries, index: number) => seriesStroke(series, index, chart.split);
    const groupBars = short && chart.split === true;
    const labelBars = groupBars && count === 1 && drawn.some((series) => hasBar(series.points[0]?.value ?? null));
    const dots: ReactElement[] = [], rings: ReactElement[] = [];
    const showPoint = (series: MonitorSeries, index: number) => !dense || index === chosen ||
      !finite(series.points[index - 1]?.value ?? null) && !finite(series.points[index + 1]?.value ?? null);
    if (!empty && !bars) traces.forEach((series, order) => {
      const { stroke } = inkFor(series, drawn.indexOf(series));
      const earlier = separateTies ? traces.slice(0, order) : [];
      series.points.forEach((point, index) => {
        if (!finite(point.value) || !showPoint(series, index)) return;
        const x = xOf(index), y = yOf(point.value), radius = index === chosen ? 4.5 : 3.5;
        const opacity = partial(point) ? 0.4 : 1, key = `${series.id}-${point.start}`;
        const matches = earlier.filter((other) => other.points[index]?.value === point.value && showPoint(other, index)).length;
        if (matches === 0) dots.push(<path key={key} data-point="visible" d={`M${x} ${y}h0`} vectorEffect="non-scaling-stroke"
          style={{ fill: "none", stroke, strokeWidth: radius * 2, strokeLinecap: "round", opacity }} />);
        else rings.push(<circle key={key} data-point="visible" cx={`${x / WIDTH * 100}%`} cy={`${y / HEIGHT * 100}%`} r={radius + matches * 3}
          style={{ fill: "none", stroke, strokeWidth: 2, opacity }} />);
      });
    });
    const firstPlot = chart.panels?.length ? "-1" : "";
    const showTooltip = chosen !== null && (plotReadout === id || navigation === undefined && plotReadout === null && suffix === firstPlot);
    const modelLines = readout?.lines.filter((line) => panelKey === undefined || readout.empty || line.panelKey === panelKey);
    const lines = modelLines?.length ? modelLines : drawn.map((series) => {
      const value = chosen === null ? null : series.points[chosen]?.value ?? null;
      return { label: series.label, value: finite(value) ? chart.format(value) : "no data" };
    });
    const x = chosen === null ? 0 : xOf(chosen) / WIDTH * 100;
    const heldReadout = held && showTooltip;
    const tooltip = <div id={readoutId} data-testid={`monitor-readout-${id}`} role={showTooltip ? "tooltip" : undefined} aria-live="polite" aria-atomic="true"
      style={{ minWidth: 0, overflowWrap: "anywhere", boxSizing: "border-box", fontSize: 12, lineHeight: "15px",
        fontVariantNumeric: "tabular-nums", color: "var(--text)", ...(heldReadout ? {} : {
          position: "absolute", top: 6, left: `${x}%`, transform: `translateX(-${x}%)`, pointerEvents: "none", zIndex: 1,
          width: "max-content", maxWidth: "min(264px, 100%)",
          ...(showTooltip ? { background: "var(--surface)", padding: "6px 8px", border: "1px solid var(--border-strong)", borderRadius: "var(--radius)", boxShadow: "var(--shadow)" } : {})
        }) }}>
      {showTooltip && chosenPoint !== undefined && <>
        <div style={{ fontWeight: 600 }}>{heldReadout && "Held: "}<span data-readout-bucket="">
          {bucketIntervalWords(chosenPoint.start, chosenPoint.end, zone, chart.bucket)}</span></div>
        {(readout?.partial ?? partial(chosenPoint)) && <div className="muted">{readout?.partialWords ?? "partial bucket"}</div>}
        <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {lines.map((line, index) => {
            const seriesIndex = drawn.findIndex((series) => series.label === line.label);
            return <li key={index} style={{ display: "flex", alignItems: "baseline", gap: 4, minWidth: 0 }}>
              {seriesIndex >= 0 && <Swatch ink={inkFor(drawn[seriesIndex]!, seriesIndex)} width={18} />}
              <span>{`${line.label}: ${line.value}`}</span>
            </li>;
          })}
        </ul>
        {readout?.note !== undefined && <div className="muted">{readout.note}</div>}
      </>}
    </div>;
    const clearSelection = (actions: HTMLElement | null) => {
      actions?.parentElement?.querySelector<HTMLElement>(PLOT)?.focus({ preventScroll: true });
      move(null);
    };
    // The pointer can leave the marks for the actions without dismissing the bucket on the way.
    return <div style={{ display: "grid", gridTemplateColumns: LABEL_COLUMN, columnGap: 8, rowGap: 4 }}
      onPointerLeave={renderBucketActions === undefined ? undefined : (event) => { if (event.pointerType !== "touch") clearPointer(); }}>
      <div aria-hidden="true" style={{ position: "relative", height: plotHeight }}>
        {yTicks.map((tick) => <span key={tick} data-tick="y" title={axisWords(tick)} style={{ ...tickText,
          position: "absolute", right: 0, top: `${round((1 - (showScale ? share(tick, scale) : 0)) * 100)}%`, transform: "translateY(-50%)",
          maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis" }}>{axisWords(tick)}</span>)}
      </div>
      <div ref={pickable ? latencyPlot : undefined} data-testid={`monitor-plot-${id}`} data-monitor-plot=""
        data-local-escape={canClearBucket ? "" : undefined}
        tabIndex={pickerFocus === null && (navigation?.tabStop ?? chart.id + firstPlot) === id ? 0 : -1}
        aria-describedby={readoutId} aria-label={`${name}: the crosshair's bucket${pickable ? ". Press L to pick a percentile." : ""}`}
        onFocus={(event) => {
          if (navigation !== undefined) navigation.focus(id);
          else setFocused(id);
          const inCharts = event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-testid='monitor-charts']") === event.currentTarget.closest("[data-testid='monitor-charts']");
          if (!pressed.current && !held && (chosen === null || navigation !== undefined && !inCharts)) move(newest(drawn));
        }} onBlur={(event) => {
          if (navigation !== undefined) return;
          setFocused(null);
          if (!(event.relatedTarget instanceof Element && event.relatedTarget.matches(PLOT))) move(null);
        }} onKeyDown={(event) => onKeyDown(event, drawn, id)}
        onPointerMove={(event) => { if (event.pointerType !== "touch" && !held) onPointer(event, id); }}
        onPointerDown={(event) => {
          const touch = event.pointerType === "touch";
          if (event.button !== 0 && !touch) return;
          focusPlot(event.currentTarget);
          if (touch && !held) onPointer(event, id);
        }}
        onClick={(event) => {
          focusPlot(event.currentTarget);
          onPointer(event, id, true);
        }} onPointerLeave={(event) => {
          if (renderBucketActions !== undefined && event.relatedTarget != null && event.relatedTarget instanceof Node &&
            event.currentTarget.parentElement?.contains(event.relatedTarget)) return;
          if (event.pointerType !== "touch") clearPointer();
        }} onPointerCancel={clearPointer}
        style={{ position: "relative", height: plotHeight, minWidth: 0, outlineOffset: 2, touchAction: "pan-y" }}>
        <svg role="img" aria-labelledby={summaryId} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none"
          style={{ display: "block", width: "100%", height: "100%", overflow: "visible" }}>
          {yTicks.map((tick) => {
            const y = showScale ? yOf(tick) : HEIGHT;
            const axis = tick === 0;
            return <line key={tick} x1="0" x2={WIDTH} y1={y} y2={y} data-axis={axis ? "x" : undefined} vectorEffect="non-scaling-stroke"
              style={{ stroke: axis ? "var(--border-strong)" : "var(--border)", strokeWidth: 1 }} />;
          })}
          {buckets.map((bucket, index) => partial(bucket) && <rect key={bucket.start} data-partial-band="" x={round(index * band)} y="0"
            width={round(band)} height={HEIGHT} style={{ fill: "var(--surface-2)", opacity: 0.8 }} />)}
          {held && chosen !== null && <rect data-crosshair="" data-held-band="" x={round(chosen * band)} y="0"
            width={round(band)} height={HEIGHT} vectorEffect="non-scaling-stroke"
            style={{ fill: "var(--primary-soft)", fillOpacity: 0.55, stroke: "var(--primary-ink)", strokeWidth: 1 }} />}
          {!empty && drawn.map((series, index) => series.mean !== undefined && Number.isFinite(series.mean) && (
            <line key={`mean-${series.id}`} data-mean={series.id} x1="0" x2={WIDTH} y1={yOf(series.mean)} y2={yOf(series.mean)} vectorEffect="non-scaling-stroke"
              style={{ ...inkFor(series, index), strokeWidth: 1, strokeDasharray: "1 4", opacity: 0.8 }} />
          ))}
          {!empty && bars && drawn.map((series, index) => {
            const slot = band / drawn.length;
            const width = Math.min(62, slot * 0.8), baseline = yOf(0);
            const stride = labelBars ? slot : width * 1.25;
            const ink = inkFor(series, index);
            return series.points.map((point, indexAt) => {
              if (!hasBar(point.value)) return null;
              const y = yOf(point.value), thin = HEIGHT / plotHeight, markHeight = Math.max(thin, Math.abs(y - baseline));
              const outline = groupBars ? { ...ink, fillOpacity: indexAt === chosen ? 0.45 : 0.3, strokeWidth: 2 } : undefined;
              return <rect key={point.start} data-bar={series.id} x={round(xOf(indexAt) + stride * (index - (drawn.length - 1) / 2) - width / 2)}
                y={round(Math.min(HEIGHT - markHeight, y, baseline))} width={round(width)} height={round(markHeight)} rx={Math.min(4, width / 2)}
                vectorEffect={groupBars ? "non-scaling-stroke" : undefined}
                style={{ fill: ink.stroke, ...outline, opacity: partial(point) ? 0.4 : groupBars || indexAt === chosen ? 1 : 0.8 }} />;
            });
          })}
          {!empty && !bars && traces.map((series) => {
            let d = "", faint = "", open = false;
            series.points.forEach((point, index) => {
              if (!finite(point.value) || partial(point)) { open = false; return; }
              d += `${open ? "L" : "M"}${xOf(index)} ${yOf(point.value)}`;
              open = true;
            });
            series.points.forEach((point, index) => {
              if (!partial(point) || !finite(point.value)) return;
              const joined = [index - 1, index + 1].filter((other) => finite(series.points[other]?.value ?? null) && !partial(series.points[other]));
              const start = `M${xOf(index)} ${yOf(point.value)}`;
              if (joined.length === 0) faint += `${start}h0`;
              for (const other of joined) faint += `${start}L${xOf(other)} ${yOf(series.points[other]!.value!)}`;
            });
            const line: CSSProperties = { ...inkFor(series, drawn.indexOf(series)), fill: "none", strokeWidth: 2, strokeLinejoin: "round", strokeLinecap: "round" };
            return [<path key={series.id} data-series={series.id} d={d} vectorEffect="non-scaling-stroke" style={line} />,
              faint !== "" && <path key={`${series.id}-partial`} data-series-partial={series.id} d={faint} vectorEffect="non-scaling-stroke" style={{ ...line, opacity: 0.4 }} />];
          })}
          {chosen !== null && !held && <line data-crosshair="" x1={xOf(chosen)} x2={xOf(chosen)} y1="0" y2={HEIGHT} vectorEffect="non-scaling-stroke"
            style={{ stroke: "var(--text-2, #52525b)", strokeWidth: 1 }} />}
          {dots}
        </svg>
        {/* A separate viewport keeps rings circular. The outer box clips only the plot's sides. */}
        {rings.length > 0 && <div aria-hidden="true" style={{ position: "absolute", inset: "-20px 0", overflow: "hidden", pointerEvents: "none" }}>
          <svg focusable="false" style={{ position: "absolute", insetBlockStart: 20, width: "100%", height: "calc(100% - 40px)", overflow: "visible" }}>{rings}</svg>
        </div>}
        {buckets.map((bucket, index) => partial(bucket) && (index === 0 || index === count - 1) && <span key={bucket.start} aria-hidden="true" data-partial-label=""
          style={{ ...tickText, position: "absolute", top: 2, left: `${xOf(index) / 10}%`, transform: `translateX(-${xOf(index) / 10}%)`, fontStyle: "italic" }}>partial</span>)}
        {empty && <p className="muted" style={{ position: "absolute", inset: 0, margin: 0, display: "grid", placeItems: "center", fontSize: 13, pointerEvents: "none" }}>
          {chart.split === true && drawn.length === 0 && given !== undefined ? "No group lines shown" : "No data in this range"}</p>}
        {!heldReadout && tooltip}
      </div>
      {labelBars && <div aria-hidden="true" style={{ gridColumn: 2, display: "grid", gridTemplateColumns: `repeat(${drawn.length}, minmax(0, 1fr))` }}>
        {drawn.map((series, index) => hasBar(series.points[0]?.value ?? null) && <span key={series.id} data-bar-label={series.id} title={series.label}
          style={{ gridColumn: index + 1, ...tickText, whiteSpace: "normal", textAlign: "center", paddingInline: 2, overflowWrap: "anywhere",
            display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden" }}>{series.label}</span>)}
      </div>}
      <div />
      <div aria-hidden="true" style={{ position: "relative", height: 14 }}>
        {ticks.map((index) => {
          const left = xOf(index) / 10;
          return <span key={index} data-tick="x" style={{ ...tickText, position: "absolute", top: 0, left: `${left}%`, transform: `translateX(-${left}%)` }}>
            {bucketTickWords(buckets[index]!.start, buckets[index]!.end, zone, chart.bucket)}
          </span>;
        })}
      </div>
      {showTooltip && chosenPoint !== undefined && renderBucketActions !== undefined &&
        <div data-held-actions={heldReadout ? "" : undefined} data-local-escape={canClearBucket ? "" : undefined}
          style={{ gridColumn: heldReadout && narrow ? "1 / -1" : 2, display: "flex", minWidth: 0, ...(heldReadout ? {
            flexDirection: "column", gap: 6, padding: 8, background: "var(--surface-2)", borderRadius: "var(--radius)", scrollMarginBlockEnd: 8
          } : {}) }}
          onFocus={() => navigation?.focus(id)} onKeyDown={(event) => {
            if (event.key !== "Escape" || !canClearBucket) return;
            event.preventDefault();
            event.stopPropagation();
            clearSelection(event.currentTarget);
          }}>
          {heldReadout ? tooltip : <span aria-hidden="true" style={{ flexGrow: x }} />}
          {renderBucketActions(chosenPoint, chart.id)}
          {heldReadout ? <button type="button" className="button" data-variant="secondary" aria-label="Clear held bucket"
            style={{ alignSelf: "start", minHeight: narrow ? 44 : 32 }}
            onClick={(event) => clearSelection(event.currentTarget.parentElement)}>Clear</button>
            : <span aria-hidden="true" style={{ flexGrow: 100 - x }} />}
        </div>}
    </div>;
  };

  const legendSeries = chart.panels === undefined ? chart.series : chart.split ? chart.panels[0]?.series ?? [] : [];
  return <figure data-testid={`monitor-chart-${chart.id}`} aria-labelledby={titleId}
    style={{ margin: 0, minWidth: 0, display: "grid", gap: 8, alignContent: "start", padding: "14px 16px", background: "var(--surface)", border: "1px solid var(--border)", borderRadius: "var(--radius-lg)" }}>
    <figcaption style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 8px" }}>
      <span id={titleId} style={{ fontWeight: 600, fontSize: 14, color: "var(--text)" }}>{chart.title}</span>
      <span className="muted" style={{ fontSize: 12 }}>{chart.unit}</span>
      {pickable && <div ref={picker} role="radiogroup" aria-label="Latency percentile" style={{ display: "flex", gap: 2, marginInlineStart: "auto" }}
        data-local-escape={localEscape && pickerFocus !== null ? "" : undefined}
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPickerFocus(null); }}
        onKeyDown={(event) => {
          if (pickerFocus === null) return;
          if (event.key === "Escape" && localEscape) {
            // Focus can select a bucket, so clear it after returning to the plot.
            latencyPlot.current?.focus({ preventScroll: true });
            dismissReadout(event);
            return;
          }
          const step = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : 0;
          if (step !== 0) {
            event.preventDefault();
            const marks = MONITOR_LATENCY_PERCENTILES;
            const index = (marks.indexOf(pickerFocus) + step + marks.length) % marks.length;
            onLatencyPercentile(marks[index]!);
            event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[index]?.focus();
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onLatencyPercentile(pickerFocus);
            latencyPlot.current?.focus();
          }
        }}>
        {MONITOR_LATENCY_PERCENTILES.map((percentile) => {
          const selected = chart.latencyPercentile === percentile;
          return <span key={percentile} role="radio" aria-checked={selected} tabIndex={pickerFocus === percentile ? 0 : -1}
            onFocus={() => { navigation?.focus(chart.id); setPickerFocus(percentile); }}
            onClick={(event) => { event.currentTarget.focus(); onLatencyPercentile(percentile); }}
            style={{ display: "grid", placeItems: "center", padding: "0 5px", cursor: "pointer", fontSize: 12, minHeight: narrow ? 44 : 24,
              minWidth: narrow ? 44 : 28, background: selected ? "var(--primary-soft)" : "var(--surface)", color: selected ? "var(--primary-ink)" : "var(--text-2)",
              border: `1px solid ${selected ? "var(--primary-line)" : "var(--border-strong)"}`, borderRadius: "var(--radius)" }}>{percentile}</span>;
        })}
      </div>}
    </figcaption>
    {legendSeries.length > 0 && (chart.split || legendSeries.length > 1 || legendSeries.some((series) => series.detail !== undefined)) && (
      <ul data-legend="" style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", margin: 0, padding: 0, listStyle: "none", fontSize: 12, color: "var(--text-2)" }}>
        {legendSeries.map((series, index) => <li key={series.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0, maxWidth: "100%" }}>
          <Swatch ink={seriesStroke(series, index, chart.split)} />
          <span style={{ overflowWrap: "anywhere" }}>{series.label}{series.detail !== undefined && <span className="muted">{` (${series.detail})`}</span>}</span>
        </li>)}
      </ul>
    )}
    {short && !chart.hideShortRangeHint && <p className="muted" style={{ margin: 0, fontSize: 12 }}>{chart.bucket === "5m" ? "Pick a longer range to see a line."
      : chart.bucket === "hour" ? "Pick 5 minutes to see a line." : "Pick Hour to see a line."}</p>}
    {chart.axis !== undefined && <p data-testid={`monitor-axis-${chart.id}`} className="muted" style={{ margin: 0, fontSize: 12, overflowWrap: "anywhere" }}>{chart.axis}</p>}
    {!chart.panels?.length ? drawPlot(chart.series, chart.scale, "", height, chart.title) : chart.panels.map((panel, index) => (
      <section key={panel.key} data-testid={`monitor-panel-${chart.id}-${index + 1}`} aria-label={`${chart.title}: ${panel.key}`}
        style={{ display: "grid", gap: 4, minWidth: 0 }}>
        <p style={{ margin: 0, fontSize: 13, display: "flex", flexWrap: "wrap", gap: "0 8px", alignItems: "baseline" }}>
          <span style={{ fontWeight: 600, color: "var(--text)", overflowWrap: "anywhere" }}>{panel.key}</span>
          <span className="muted" style={{ fontSize: 12 }}>{`window mean ${panel.mean.toFixed(2)} over ${panel.count.toLocaleString("en-US")} ${panel.count === 1 ? "score" : "scores"}`}</span>
        </p>
        <p data-testid={`monitor-axis-${chart.id}-${index + 1}`} className="muted" style={{ margin: "0 0 6px", fontSize: 12, overflowWrap: "anywhere" }}>{panel.axis}</p>
        {drawPlot(panel.series, panel.scale, `-${index + 1}`, narrow ? 96 : 110, `${chart.title}: ${panel.key}`, panel.key)}
      </section>
    ))}
    {chart.note && <p className="muted" style={{ margin: 0, fontSize: 12 }}>{chart.note}</p>}
    {chart.partialNote !== undefined && <p className="muted" data-testid={`monitor-partial-${chart.id}`} style={{ margin: 0, fontSize: 12 }}>{chart.partialNote}</p>}
    <p className="sr-only" id={summaryId}>{chart.summary}</p>
    <div className="sr-only">
      <table>
        <caption>{`${chart.title} (${chart.unit})`}</caption>
        <thead><tr><th scope="col">Bucket</th>{chart.series.map((series) => <th key={series.id} scope="col">{series.label}</th>)}</tr></thead>
        <tbody>{buckets.map((bucket, index) => <tr key={bucket.start}>
          <th scope="row">{bucketWords(bucket)}</th>
          {chart.series.map((series) => {
            const value = series.points[index]?.value ?? null;
            return <td key={series.id}>{finite(value) ? exactWords(value) : "No data"}</td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
  </figure>;
}
