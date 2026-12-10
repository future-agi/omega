// This walks the Monitor sheet in a real browser against the built omega dev, using a copy of the Studio fixture.
// The dev seed writes 50 made-up runs across three entries and three models in the five days ending at END, UTC
// midnight two days before the test date. It writes 120 more runs, one per entry, in the day ending seven days before
// END. The server cuts that day's breakdown to 100 groups. The day ending 19 days before END is empty. The dates
// keep the seeded runs inside omega dev's 30-day retention; the New York clock check can include earlier empty buckets.
// The walk checks tiles, breakdown totals and paging, marks, the shared crosshair and its floating tooltip, split
// groups and their colours, choosing groups to plot, and the scoped run lists behind entries, models and buckets. It checks
// the pinned header, phone filters and row details, the 7-day default, Custom ranges, short buckets, and both clocks,
// including a New York day that crosses a clock change.
// Each analytics figure is checked against the answer recorded from GET /studio/v1/runs/analytics. The route passes
// the request to omega dev and gives the browser the real answer. It holds the first answer for the loading shot,
// and makes one 500 and one 403 in Studio's error shape without asking the server. The 403 uses omega serve's
// answer for missing run analytics authorization; the test checks the owner disclosure. Both Retry reads reach omega dev.
// The run lists are checked against their requests, real responses and matching analytics figures. No provider is called. At 1440×900 and 390×844,
// the walk records monitor-seeded-<width>-<state>.png and fails if a shot is missing. It also fails on a non-loopback
// request, a CSP violation, or a page error.

import { existsSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import type { StudioRunAnalytics, StudioRunListPage } from "@omega/studio-protocol";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import {
  axeSheet, CHART_IDS, DEPLOYMENT_REFUSAL_WORDS, ERROR_WORDS, FEEDBACK_NOTE, GROUPS_CUT_NOTE, GROUPS_CUT_WORDS, LOADING_WORDS, OPEN,
  routeRealAnalytics, seedRuns, SHEET, shortTargets, shot, shotsDir, type RealAnalytics
} from "./monitor-support.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const WIDTHS = [1440, 390] as const;
const PREFIX = "monitor-seeded";
const SHARED_STATES = ["loading", "data", "data-table", "table-sorted", "crosshair", "crosshair-keys", "feedback", "feedback-keys", "partial", "by-model",
  "groups-cut", "groups-cut-note", "empty", "error", "refused", "refused-retry", "bucket-5m", "split-entry", "split-hidden", "split-sorted", "drill",
  "drill-back", "drill-table", "split-errors", "local-days", "clock-utc", "dst-day", "view-runs", "owner-details",
  "compare-chosen", "view-runs-bucket", "view-errors-bucket", "view-runs-group", "bucket-times",
  "view-runs-bucket-group", "view-runs-model", "runs-row-cue", "runs-record"] as const;
const statesAt = (width: number) => [...SHARED_STATES, ...(width === 390 ? ["phone-summary", "phone-row", "kbd-rows"] : ["pinned-header"])];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const END = Math.floor(Date.now() / DAY) * DAY - 2 * DAY;
/** A datetime-local value (the page runs in UTC) for `days` whole days and `hours` hours after END. */
const local = (days: number, hours = 0) => new Date(END + days * DAY + hours * HOUR).toISOString().slice(0, 16);
const SEEDED = { since: local(-5), until: local(0) };
/** The seeded days from 12:00 UTC of the first one, so the window cuts the first day bucket. */
const PARTIAL = { since: local(-5, 12), until: local(0) };
const CUT = { since: local(-8), until: local(-7) };
const NONE = { since: local(-20), until: local(-19) };
const monthDay = (value: string) => new Date(`${value}:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const dayWords = (start: string, timeZone = "UTC") => new Date(start).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone });
const dayInterval = ({ start, end }: { start: string; end: string }, timeZone = "UTC", hours?: number) => {
  const offset = hours === undefined ? undefined : new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
  const edge = (iso: string) => `${dayWords(iso, timeZone)}, 00:00${offset === undefined ? "" : ` ${offset.formatToParts(new Date(iso))
    .find((part) => part.type === "timeZoneName")!.value.replace("GMT", "UTC")}`}`;
  return `${edge(start)} – ${edge(end)} (${hours === undefined ? "" : `${hours} hours, `}${timeZone})`;
};
/** A datetime-local value on the clock of `timeZone` for an instant. */
const localIn = (ms: number, timeZone: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
};
const NEW_YORK = "America/New_York";
/** Find a completed New York clock change from the browser-independent Intl calendar, not from the server's buckets. */
function newYorkClockChange(end: number): { since: number; start: number; hours: number } {
  const midnights: number[] = [];
  for (let date = end - 370 * DAY; date <= end; date += DAY) {
    const midnight = [4, 5].map((hour) => date + hour * HOUR).find((at) => localIn(at, NEW_YORK).endsWith("T00:00"));
    if (midnight !== undefined && midnight <= end) midnights.push(midnight);
  }
  const changes = midnights.slice(2, -1).flatMap((start, index) => {
    const hours = (midnights[index + 3]! - start) / HOUR;
    return hours === 23 || hours === 25 ? [{ since: midnights[index]!, start, hours }] : [];
  });
  const recent = changes.filter(({ start }) => Date.now() - start < 30 * DAY).at(-1);
  // Away from a clock change, earlier buckets are valid but empty; prefer the latest 25-hour example.
  return recent ?? changes.filter(({ hours }) => hours === 25).at(-1)!;
}
const CUT_ENTRIES = Array.from({ length: 120 }, (_, at) => `agent-${String(at + 1).padStart(3, "0")}`);
const testid = (id: string) => `${SHEET} [data-testid="${id}"]`;
/** The instant a datetime-local value names in UTC (the page runs in UTC). */
const instant = (local: string) => new Date(`${local}:00Z`).toISOString();
const count = (n: number) => n.toLocaleString("en-US");

describe.each(e2eEngines())("Monitor sheet in %s over seeded runs (built omega dev; run analytics from its route)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const contexts: WatchedContext[] = [];
  const seeded: string[] = [];

  beforeAll(async () => {
    for (const width of WIDTHS) for (const state of statesAt(width)) rmSync(path.join(shotsDir(), `${PREFIX}-${width}-${state}.png`), { force: true });
    ws = await workspace(`monitor-seeded-${engine}`);
    seeded.push(seedRuns(ws.project, ws.env, { until: instant(SEEDED.until), days: 5, runs: 50 }));
    seeded.push(seedRuns(ws.project, ws.env, { until: instant(CUT.until), days: 1, runs: 120, entries: CUT_ENTRIES }));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    for (const watched of contexts) await watched.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const waitState = (page: Page, state: string, timeout = 15_000) => page.waitForSelector(`${SHEET}[data-state="${state}"]`, { timeout });
  const words = async (page: Page, selector: string) => (await page.locator(selector).innerText()).replace(/\s+/g, " ").trim();
  const value = async (page: Page, stat: string) => (await page.locator(`${testid(`monitor-stat-${stat}`)} dd`).first().innerText()).replace(/\s+/g, " ").trim();
  const clean = (watched: WatchedContext) => {
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  };
  /** Waits for the server to have answered a read after `before` answers, and returns it. */
  async function answered(real: RealAnalytics, before: number): Promise<StudioRunAnalytics> {
    await expect.poll(() => real.answers.length, { timeout: 10_000 }).toBeGreaterThan(before);
    const last = real.answers[real.answers.length - 1]!;
    expect(last.status, "the server answered 200").toBe(200);
    return last.body;
  }
  async function expandDisclosure(page: Page, id: string): Promise<void> {
    const summary = page.locator(testid(id));
    if (await summary.count() > 0 && await summary.getAttribute("aria-expanded") === "false") await summary.click();
  }
  const expandControls = (page: Page) => expandDisclosure(page, "monitor-controls-summary");
  const expandLegend = (page: Page) => expandDisclosure(page, "monitor-split-summary");
  /** Type the earlier edge first if moving left, or the later edge first if both edges move right past the old end. */
  async function chooseWindow(page: Page, real: RealAnalytics, window: { since: string; until: string }, state: "ready" | "empty",
    toInstant: (value: string) => string = instant): Promise<StudioRunAnalytics> {
    const start = page.locator(testid("monitor-since")), end = page.locator(testid("monitor-until"));
    const edits = [[start, "since", window.since], [end, "until", window.until]] as const;
    const [first, second] = window.since >= await end.inputValue() ? [edits[1], edits[0]] : edits;
    const before = real.answers.length;
    const [input, field, entered] = first;
    if (await input.inputValue() !== entered) {
      await input.fill(entered);
      const edge = toInstant(entered);
      // Each date edit triggers a read. Let the first report finish before editing the other field.
      await expect.poll(() => real.answers.slice(before).find(({ url }) => url.searchParams.get(field) === edge)?.status,
        { timeout: 10_000, message: `server answer for the first date edit: ${edge}` }).toBe(200);
      await expect.poll(() => page.locator(testid("monitor-controls")).getAttribute("aria-busy"), { timeout: 15_000 }).toBe("false");
    }
    const [lastInput, , lastValue] = second;
    if (await lastInput.inputValue() !== lastValue) await lastInput.fill(lastValue);
    const from = toInstant(window.since), to = toInstant(window.until);
    const answerForWindow = () => real.answers.slice(before).find(({ url: { searchParams } }) =>
      searchParams.get("since") === from && searchParams.get("until") === to);
    await expect.poll(() => answerForWindow()?.status, { timeout: 10_000, message: `server answer for ${from} – ${to}` }).toBe(200);
    const body = answerForWindow()!.body;
    await expect.poll(() => page.locator(SHEET).getAttribute("data-state"),
      { timeout: 15_000, message: `sheet state for ${window.since} – ${window.until} (server read ${String(body.total.runs)} runs)` }).toBe(state);
    return body;
  }
  /** Only the pointed or focused plot shows the tooltip, even as every plot shares its crosshair. */
  async function checkTooltip(page: Page, id: string, bucket: string, figures: readonly string[]) {
    const tooltip = page.locator(`${SHEET} [role="tooltip"]`);
    await expect.poll(() => tooltip.evaluateAll((items) => items.map((item) => item.getAttribute("data-testid"))), { timeout: 5_000 })
      .toEqual([`monitor-readout-${id}`]);
    expect(await tooltip.locator("[data-readout-bucket]").innerText()).toBe(bucket);
    expect(await tooltip.locator("li").allInnerTexts()).toEqual(figures);
    expect(await tooltip.getAttribute("aria-live")).toBe("polite");
  }
  const breakdownRows = (page: Page) => page.locator(`${testid("monitor-table")} [data-monitor-breakdown-row]`);
  /** Read the same figures from the wide columns or the phone's expandable metrics. */
  const rowMetrics = (page: Page) => breakdownRows(page).evaluateAll((items) => items.map((row) => {
    const metrics = row.querySelectorAll("td, details dd");
    return { key: row.querySelector("[data-testid='monitor-row-pick']")?.textContent?.trim() ?? "",
      runs: metrics[0]?.textContent?.trim() ?? "", errors: metrics[1]?.textContent?.trim() ?? "" };
  }));
  const rows = async (page: Page) => (await rowMetrics(page)).map(({ key, runs }) => ({ key, runs }));
  const rowErrors = async (page: Page) => (await rowMetrics(page)).map(({ key, errors }) => ({ key, errors }));
  const breakdownRow = (page: Page, key: string) => breakdownRows(page).filter({ has: page.locator(`[data-testid="monitor-row-pick"][data-key="${key}"]`) });
  /** Scroll the target below the sticky header rather than behind it. */
  async function showBelowHeader(page: Page, target: Locator) {
    const head = await page.locator(testid("monitor-head")).boundingBox();
    expect(head).not.toBeNull();
    await target.evaluate((element, headingHeight) => {
      const sheet = element.closest<HTMLElement>('[data-testid="monitor-sheet"]')!;
      sheet.scrollTop += element.getBoundingClientRect().top - sheet.getBoundingClientRect().top - headingHeight - 12;
    }, head!.height);
  }
  async function inViewport(locator: Locator, page: Page) {
    const box = await locator.boundingBox();
    const { width, height } = page.viewportSize()!;
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height);
    return box!;
  }
  async function focusBucket(page: Page, chart: "runs" | "errors", index: number) {
    const plot = page.locator(testid(`monitor-plot-${chart}`));
    await plot.focus();
    await page.keyboard.press("Home");
    for (let step = 0; step < index; step++) await page.keyboard.press("ArrowRight");
    return plot;
  }
  /** Each chart figure wider inside than its box (scrollWidth past clientWidth by more than a pixel), as "id scrollWidth>clientWidth". */
  const overflowing = (page: Page) => page.locator(`${SHEET} [data-testid^="monitor-chart-"]`).evaluateAll((items) => items
    .filter((item) => item.scrollWidth > item.clientWidth + 1)
    .map((item) => `${item.getAttribute("data-testid") ?? ""} ${String(item.scrollWidth)}>${String(item.clientWidth)}`));
  /** Each group's runs summed over the answer's buckets, as the server sent them. */
  const groupRuns = (data: StudioRunAnalytics) => {
    const runs = new Map<string, number>();
    for (const bucket of data.buckets) for (const group of bucket.groups) runs.set(group.key, (runs.get(group.key) ?? 0) + group.runs);
    return runs;
  };

  /** Each group's figures summed over the answer's buckets, as the server sent them (cost in picodollars, as the sheet sums it). */
  const groupSums = (data: StudioRunAnalytics) => {
    const sums = new Map<string, { runs: number; errors: number; finished: number; tokens: number; maxMs: number | null; pico: bigint; priced: boolean }>();
    for (const bucket of data.buckets) for (const group of bucket.groups) {
      const sum = sums.get(group.key) ?? { runs: 0, errors: 0, finished: 0, tokens: 0, maxMs: null, pico: 0n, priced: false };
      sums.set(group.key, {
        runs: sum.runs + group.runs, errors: sum.errors + group.errors, finished: sum.finished + group.finished, tokens: sum.tokens + group.tokens.total,
        maxMs: group.latency.maxMs === null ? sum.maxMs : Math.max(sum.maxMs ?? 0, group.latency.maxMs),
        pico: sum.pico + (group.cost.usd === null ? 0n : BigInt(Math.round(group.cost.usd * 1e12))), priced: sum.priced || group.cost.usd !== null
      });
    }
    return sums;
  };
  /** A duration as the sheet writes it (monitor-model formatMs). */
  const ms = (value: number) => {
    if (Math.round(value) < 1000) return `${String(Math.round(value))} ms`;
    if (value < 9_950) return `${String(Number((value / 1000).toFixed(1)))} s`;
    const seconds = Math.round(value / 1000);
    if (seconds < 60) return `${String(seconds)} s`;
    if (seconds < 3600) return `${String(Math.floor(seconds / 60))} min${seconds % 60 ? ` ${String(seconds % 60)} s` : ""}`;
    const minutes = Math.round(seconds / 60);
    return `${String(Math.floor(minutes / 60))} h${minutes % 60 ? ` ${String(minutes % 60)} min` : ""}`;
  };
  const rate = (errors: number, finished: number) => finished === 0 ? "—" : `${String(Number(((errors / finished) * 100).toFixed(1)))}%`;
  const statDuration = (value: number | null) => value === null ? "—" : value < 1000 ? `${value.toFixed(1)} ms` : `${(value / 1000).toFixed(1)} s`;
  const latencyTile = async (page: Page, data: StudioRunAnalytics) => {
    expect(await words(page, `${testid("monitor-stat-latency")} dt`)).toBe("Latency");
    expect(await value(page, "latency")).toBe((["p50", "p95", "p99"] as const).map((label) => `${label} ${statDuration(data.total.latency[`${label}Ms`])}`).join(" "));
  };
  const exactCost = async (page: Page) => {
    const info = page.locator(testid("monitor-cost-info"));
    if (await info.getAttribute("aria-expanded") === "false") await info.click();
    const detail = await words(page, `${SHEET} #monitor-cost-details`);
    expect(detail).toContain("Cost is an estimate in US dollars.");
    return Number(detail.match(/Exact sum of priced calls: \$([0-9,]+(?:\.[0-9]+)?)\./)?.[1]?.replaceAll(",", ""));
  };
  const tableTotal = async (page: Page, data: StudioRunAnalytics, width: number) => {
    const table = page.locator(testid("monitor-table"));
    const summary = table.locator('summary[aria-label="Metrics for total"]');
    if (width === 390) await summary.click();
    const metrics = width === 390 ? summary.locator("..").locator("dd") : table.locator("tfoot td");
    const normalized = (await metrics.allInnerTexts()).slice(0, 6).map((text) => text.replace(/\s+/g, " ").trim());
    const errorRate = data.total.finished === 0 ? "— (no finished runs)"
      : `${rate(data.total.errors, data.total.finished)} (${count(data.total.errors)} of ${count(data.total.finished)})`;
    expect(normalized, "Total is the window slice, not a sum of the visible rows").toEqual([
      count(data.total.runs), count(data.total.errors), errorRate,
      data.total.latency.maxMs === null ? "—" : ms(data.total.latency.maxMs), count(data.total.tokens.input), count(data.total.tokens.output)
    ]);
    const exact = metrics.nth(6).locator('span[title^="$"]');
    if (data.total.cost.usd === null) expect(await exact.count()).toBe(0);
    else expect(Number((await exact.getAttribute("title"))?.slice(1).replaceAll(",", ""))).toBe(data.total.cost.usd);
    expect(await metrics.nth(7).locator("span").allInnerTexts()).toEqual(data.total.feedback.map((item) => `${item.key} ${item.mean.toFixed(2)} (${count(item.count)})`));
    if (width === 390) await summary.click();
  };
  const runsWords = (n: number) => `${count(n)} ${n === 1 ? "run" : "runs"}`;
  /** The test id of the focused element, with the legend entry it sits in: "monitor-split-toggle@triage". */
  const active = (page: Page) => page.evaluate(() => {
    const element = document.activeElement;
    const group = element?.closest("[data-split-group]")?.getAttribute("data-split-group");
    const key = element?.getAttribute("data-key");
    return `${element?.getAttribute("data-testid") ?? element?.tagName ?? ""}${group ? `@${group}` : key ? `#${key}` : ""}`;
  });
  /** Follow the browser's real request and match its full first page to what the reader sees. */
  async function openScopedRuns(page: Page, open: () => Promise<void>, scope: {
    since: string; end: string; entry?: string; model?: string; zone?: string | undefined; errorsOnly?: boolean; total: number;
  }) {
    const responsePromise = page.waitForResponse((response) => response.request().method() === "GET" &&
      new URL(response.url()).pathname === "/studio/v1/runs", { timeout: 10_000 });
    const [response] = await Promise.all([responsePromise, open()]);
    const query = new URL(response.url()).searchParams;
    expect(query.get("since")).toBe(scope.since);
    expect(query.get("until")).toBe(scope.end);
    expect(query.get("entry")).toBe(scope.entry ?? null);
    expect(query.get("model")).toBe(scope.model ?? null);
    expect(query.get("status")).toBe(scope.errorsOnly === true ? "failed,interrupted" : null);
    expect(response.status()).toBe(200);
    const listed = await response.json() as StudioRunListPage;
    expect(scope.total, "the fixture supplies runs for this scope").toBeGreaterThan(0);
    expect(listed.total, "the server's list total equals its analytics count").toBe(scope.total);
    expect(listed.runs).toHaveLength(scope.total);
    expect(listed.nextOffset).toBeNull();
    for (const run of listed.runs) {
      if (scope.entry !== undefined) expect(run.entryId).toBe(scope.entry);
      expect(Date.parse(run.createdAt)).toBeGreaterThanOrEqual(Date.parse(scope.since));
      expect(Date.parse(run.createdAt)).toBeLessThan(Date.parse(scope.end));
      if (scope.errorsOnly === true) expect(run.status).toBe("failed");
    }
    const zone = scope.zone ?? "UTC";
    const clock = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23", timeZone: zone, ...(zone === "UTC" ? {} : { timeZoneName: "shortOffset" }) });
    const interval = `${clock.format(new Date(scope.since))} – ${clock.format(new Date(scope.end))} ${zone}`;
    const label = scope.errorsOnly === true ? "Failed or interrupted runs" : "Runs";
    const dialog = page.getByRole("dialog", { name: "Runs", exact: true });
    const list = dialog.getByRole("list", { name: "Runs", exact: true });
    await expect.poll(() => list.getByTestId("runs-row").evaluateAll((items) => items.map((item) => ({
      id: item.getAttribute("data-run-id"), status: item.querySelector("[data-status]")?.getAttribute("data-status")
    }))), { timeout: 5_000 }).toEqual(listed.runs.map((run) => ({ id: run.id, status: run.status })));
    const group = scope.entry !== undefined ? ` Entry: ${scope.entry}.` : scope.model !== undefined ? ` Model: ${scope.model}.` : "";
    expect(await dialog.locator("header").getByText(`${label} created ${interval}, newest first.${group}`, { exact: true }).isVisible()).toBe(true);
    const status = dialog.getByTestId("runs-status");
    expect(await status.isVisible()).toBe(true);
    expect(await status.isEnabled()).toBe(true);
    expect(await status.inputValue()).toBe(scope.errorsOnly === true ? "failed,interrupted" : "");
    expect(await dialog.getByText(`Showing ${scope.total} of ${scope.total}`, { exact: true }).isVisible()).toBe(true);
    expect(await page.locator(SHEET).isVisible()).toBe(false);
    await page.mouse.move(1, 1);
    return dialog;
  }
  async function backToMonitor(page: Page, dialog: Locator, opener: Locator) {
    await dialog.getByRole("button", { name: "Back to Monitor", exact: true }).press("Enter");
    await page.locator(SHEET).waitFor({ state: "visible" });
    await expect.poll(() => opener.evaluate((button) => document.activeElement === button)).toBe(true);
  }
  /** Each plot's test id and the series it draws. */
  const plotSeries = (page: Page) => page.locator(`${SHEET} [data-monitor-plot]`).evaluateAll((plots) => plots.map((plot) => ({
    plot: plot.getAttribute("data-testid") ?? "", series: [...new Set([...plot.querySelectorAll("[data-series], [data-bar]")].map((item) => item.getAttribute("data-series") ?? item.getAttribute("data-bar") ?? ""))]
  })));
  const legendColours = (page: Page) => page.locator(`${testid("monitor-split-legend")} li[data-split-group]`)
    .evaluateAll((items) => Object.fromEntries(items.map((item) => [item.getAttribute("data-split-group"), getComputedStyle(item.querySelector("svg line")!).stroke])));
  const legendKeys = (page: Page) => page.locator(`${testid("monitor-split-legend")} li[data-split-group]`)
    .evaluateAll((items) => items.map((item) => item.getAttribute("data-split-group") ?? ""));

  /**
   * A page at `width` on the clock of `timeZone` with the real analytics route, the sheet open on the 5 seeded days by
   * day (typed as that clock's times for the seeded instants), and the server's answer to that window.
   */
  async function openSeeded(width: number, timeZone = "UTC"): Promise<{ watched: WatchedContext; page: Page; real: RealAnalytics; data: StudioRunAnalytics }> {
    const watched = await watchedContext(browser, { viewport: { width, height: width === 390 ? 844 : 900 }, timezoneId: timeZone });
    contexts.push(watched);
    const page = await watched.context.newPage();
    const real = await routeRealAnalytics(page);
    await page.goto(dev.link);
    await page.waitForSelector(HOME_READY, { timeout: 30_000 });
    await page.locator(OPEN).click();
    const first = await answered(real, 0);
    expect(first.window).toMatchObject({ bucket: "day", by: "entry", zone: timeZone });
    await waitState(page, "ready");
    await expandControls(page);
    const since = END - 5 * DAY;
    const typed = { since: localIn(since, timeZone), until: localIn(END, timeZone) };
    const instants = new Map([[typed.since, new Date(since).toISOString()], [typed.until, new Date(END).toISOString()]]);
    const data = await chooseWindow(page, real, typed, "ready", (value) => instants.get(value) ?? value);
    expect(data.window).toMatchObject({ bucket: "day", by: "entry", zone: timeZone });
    expect(data.total.runs).toBe(50);
    expect(data.buckets).toHaveLength(timeZone === "UTC" ? 5 : 6);
    return { watched, page, real, data };
  }

  it("the dev seed wrote both sets of runs", async () => {
    const runs = await dev.api<{ total: number }>("/studio/v1/runs?limit=1");
    expect(runs.total, "omega dev lists every seeded run (retention kept them)").toBe(170);
    expect(seeded[0]).toContain(`Seeded 50 runs (8 failed, 40 feedback items) from ${instant(SEEDED.since)} to ${instant(SEEDED.until)} into `);
    expect(seeded[1]).toContain(`Seeded 120 runs (20 failed, 94 feedback items) from ${instant(CUT.since)} to ${instant(CUT.until)} into `);
  });

  describe.each(WIDTHS)("at %i px", (width) => {
    it("loading, the seeded figures as the server read them, the crosshair by pointer and keys, the feedback scale, a partial bucket, by model, groups cut, an empty window, a failed read and a deployment refusal", async () => {
      const watched = await watchedContext(browser, { viewport: { width, height: width === 390 ? 844 : 900 }, timezoneId: "UTC" });
      contexts.push(watched);
      const page = await watched.context.newPage();
      const real = await routeRealAnalytics(page);
      let release!: () => void;
      // Loading: the server's answer to the first read is held back while the sheet is shot, then passed on as it came.
      real.next({ kind: "hold", release: new Promise<void>((resolve) => { release = resolve; }) });
      await page.goto(dev.link);
      await page.waitForSelector(HOME_READY, { timeout: 30_000 });
      const monitor = page.locator(OPEN);
      if (width === 390) {
        const label = monitor.getByText("Monitor", { exact: true });
        expect(await label.isVisible()).toBe(true);
        await inViewport(label, page);
      }
      await monitor.click();
      await waitState(page, "loading", 5_000);
      expect(await words(page, testid("monitor-status"))).toContain(LOADING_WORDS);
      expect(await page.locator(testid("monitor-placeholder")).isVisible()).toBe(true);
      expect(await page.locator(`${SHEET} [data-testid^="monitor-placeholder-"]`).count()).toBe(CHART_IDS.length);
      await shot(page, width, "loading", PREFIX);
      release();
      const first = await answered(real, 0);
      await waitState(page, "ready");
      expect(first.window).toMatchObject({ bucket: "day", by: "entry", zone: "UTC" });
      expect(Date.parse(first.window.until) - Date.parse(first.window.since)).toBe(7 * DAY);
      expect(await value(page, "runs")).toBe(count(first.total.runs));
      if (width === 390) {
        const summary = page.locator(testid("monitor-controls-summary"));
        expect(await summary.innerText()).toBe("Last 7 days · Day · Your time · No split");
        expect(await summary.getAttribute("aria-expanded")).toBe("false");
        expect(await page.locator(testid("monitor-since")).isVisible()).toBe(false);
        await shot(page, width, "phone-summary", PREFIX);
        await expandControls(page);
        expect(await summary.getAttribute("aria-expanded")).toBe("true");
        expect(await page.locator(testid("monitor-since")).isVisible()).toBe(true);
        await summary.click();
        expect(await page.locator(testid("monitor-since")).isVisible()).toBe(false);
        await expandControls(page);
      }
      for (const group of ["Range", "Per", "Clock"]) {
        const radios = page.locator(SHEET).getByRole("radiogroup", { name: group, exact: true });
        expect(await radios.locator('[role="radio"][tabindex="0"][aria-checked="true"]').count()).toBe(1);
        expect(await radios.locator('[role="radio"][tabindex="0"]').count()).toBe(1);
      }

      // The 5 seeded days by day: the figures are the server's.
      const data = await chooseWindow(page, real, SEEDED, "ready");
      expect(data.window.bucket).toBe("day");
      expect(data.window.by).toBe("entry");
      expect(data.total.runs, "the server read every seeded run").toBe(50);
      expect(data.buckets.length).toBe(5);
      expect(await value(page, "runs"), "Runs is the server's total").toBe(count(data.total.runs));
      expect(await value(page, "error-rate"), "Error rate is the server's").toBe(`${String(Number(((data.total.errorRate ?? 0) * 100).toFixed(1)))}%`);
      expect(await value(page, "tokens"), "Tokens is the server's total").toBe(count(data.total.tokens.total));
      await latencyTile(page, data);
      expect(await value(page, "cost")).toBe(data.total.cost.usd! < 0.005 ? "<$0.01" : `$${data.total.cost.usd!.toFixed(2)}`);
      expect(await exactCost(page), "the exact cost is the server's sum").toBe(data.total.cost.usd);
      expect(data.total.cost.unpricedCalls, "the seed's unpriced model").toBeGreaterThan(0);
      expect(await words(page, testid("monitor-stat-cost-detail"))).toContain(`${count(data.total.cost.unpricedCalls)} unpriced call`);
      expect(await words(page, testid("monitor-unpriced"))).toContain("seed:unpriced-local");
      expect(await page.locator(testid("monitor-local-days")).count(), "Your time does not show the UTC comparison note").toBe(0);
      expect(await page.locator(testid("monitor-by")).inputValue(), "Split by starts at None").toBe("none");
      expect(await page.locator(testid("monitor-split-legend")).count(), "no split legend while Split by is None").toBe(0);
      expect(await words(page, testid("monitor-chart-feedback")), "the seed's helpful key is yes/no").toContain(FEEDBACK_NOTE);
      const status = (await page.locator(testid("monitor-status")).textContent() ?? "").trim();
      expect(status).toBe(`Showing ${runsWords(data.total.runs)} created ${monthDay(SEEDED.since)} – ${monthDay(SEEDED.until)} your time, per day, no split.`);
      expect(await words(page, testid("monitor-status"))).toMatch(/, per day, no split\.$/);
      expect(await words(page, testid("monitor-stat-error-rate-detail")), "the error rate's errors and finished runs are the server's")
        .toBe(`${count(data.total.errors)} of ${count(data.total.finished)} ${data.total.finished === 1 ? "finished run" : "finished runs"}`);
      expect(await words(page, testid("monitor-range-custom")), "a window no preset matches is marked Custom").toBe("Custom");
      for (const range of ["24h", "7d", "30d"]) expect(await page.locator(testid(`monitor-range-${range}`)).getAttribute("aria-checked")).toBe("false");
      const byEntry = groupRuns(data);
      expect([...byEntry.keys()].sort()).toEqual(["refunds", "summarize", "triage"]);
      expect((await rows(page)).map((row) => [row.key, row.runs]).sort(), "a row per group, with the server's runs")
        .toEqual([...byEntry].map(([key, runs]) => [key, count(runs)]).sort());
      await tableTotal(page, data, width);
      for (const id of ["monitor-error", "monitor-groups-cut", "monitor-truncated", "monitor-unreadable"]) expect(await page.locator(testid(id)).count(), `${id} absent`).toBe(0);
      if (width === 390) {
        expect(await page.evaluate(() => document.documentElement.scrollWidth), "no page sideways scroll at 390").toBeLessThanOrEqual(390);
        expect(await shortTargets(page, 44), "targets under 44 px at 390").toEqual([]);
      }
      expect(await axeSheet(page), "axe serious/critical in the seeded sheet").toEqual([]);
      await page.locator(SHEET).evaluate((element) => { element.scrollTop = 0; });
      await shot(page, width, "data", PREFIX);
      await page.locator(testid("monitor-cost-info")).click();
      const table = page.locator(testid("monitor-table"));
      const breakdown = page.getByRole("heading", { name: "Breakdown by entry", exact: true });
      await showBelowHeader(page, breakdown);
      await shot(page, width, "data-table", PREFIX);
      if (width === 390) {
        const key = (await rows(page))[0]!.key;
        const row = breakdownRow(page, key);
        const name = row.getByTestId("monitor-row-pick");
        const action = row.getByRole("button", { name: `View runs for ${key}`, exact: true });
        expect(await name.innerText()).toBe(key);
        expect(await action.innerText()).toBe("View runs");
        const groupBox = await inViewport(name, page);
        const actionBox = await inViewport(action, page);
        expect(actionBox.x).toBeGreaterThanOrEqual(groupBox.x + groupBox.width);
        expect(actionBox.y + actionBox.height / 2).toBeCloseTo(groupBox.y + groupBox.height / 2, 0);
        expect(await table.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        const metrics = row.locator("details");
        const summary = metrics.locator("summary");
        expect(await metrics.locator("dl").isVisible()).toBe(false);
        expect(await row.getByText(`Runs ${count(byEntry.get(key)!)}`, { exact: true }).isVisible()).toBe(true);
        await summary.click();
        expect(await metrics.locator("dl").isVisible()).toBe(true);
        expect(await metrics.locator("dd").first().innerText()).toBe(count(byEntry.get(key)!));
        expect(await metrics.locator("dd").nth(1).innerText()).toBe(count(groupSums(data).get(key)!.errors));
        await shot(page, width, "phone-row", PREFIX);
        await summary.click();

        const expected = [...(await rows(page)).map(({ key }) => `Metrics for ${key}`), "Metrics for total"];
        const reached: string[] = [];
        const summaries = table.locator("summary");
        const focusInBreakdown = () => table.evaluate((element) => element.contains(document.activeElement));
        await name.focus();
        expect(await active(page)).toBe(`monitor-row-pick#${key}`);
        for (let step = 0; step < 40 && await focusInBreakdown(); step++) {
          const focused = summaries.and(page.locator(":focus"));
          if (await focused.count() === 0) {
            await page.keyboard.press("Tab");
            continue;
          }
          const label = (await focused.getAttribute("aria-label"))!;
          expect(label, "Tab reaches the row summaries in order").toBe(expected[reached.length]);
          const current = summaries.nth(reached.length);
          reached.push(label);
          if (label === "Metrics for total") {
            await showBelowHeader(page, breakdown);
            await shot(page, width, "kbd-rows", PREFIX);
          }
          await page.keyboard.press("Tab");
          expect(await current.evaluate((element) => document.activeElement === element), `${label} is left after one Tab`).toBe(false);
          if (label === "Metrics for total") expect(await focusInBreakdown(), "Tab from Total leaves the breakdown").toBe(false);
        }
        expect(reached, "Tab reaches every summary including Total").toEqual(expected);
      }

      // Sort the breakdown by errors, then reverse the order.
      const errorsBy = groupSums(data);
      const sortedBy = (descending: boolean) => [...errorsBy].sort(([a, x], [b, y]) => (descending ? y.errors - x.errors : x.errors - y.errors) || (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, sum]) => ({ key, errors: count(sum.errors) }));
      const sortHead = `${testid("monitor-table")} thead th`;
      const sortErrors = page.locator(testid("monitor-table-sort-errors"));
      const direction = page.locator(testid("monitor-table-phone-direction"));
      if (width === 390) {
        const sort = page.locator(testid("monitor-table-phone-sort"));
        expect(await sort.inputValue()).toBe("runs");
        await sort.selectOption({ label: "Errors" });
        expect(await direction.innerText()).toBe("Descending");
      } else {
        expect(await page.locator(`${sortHead}[aria-sort]`).count(), "no column is sorted before a header is chosen").toBe(0);
        await sortErrors.click();
        expect(await page.locator(`${sortHead}[aria-sort]`).count(), "one sorted column").toBe(1);
        expect(await sortErrors.locator("..").getAttribute("aria-sort")).toBe("descending");
        expect(await sortErrors.innerText()).toBe("Errors ↓");
      }
      await expect.poll(() => rowErrors(page), { timeout: 5_000, message: "rows by errors, most first" }).toEqual(sortedBy(true));
      expect((await rowErrors(page))[0]!.errors, "the first row has the most errors").toBe(count(Math.max(...[...errorsBy.values()].map((sum) => sum.errors))));
      const firstRow = breakdownRows(page).first();
      const firstMetrics = firstRow.locator("summary");
      if (width === 390) {
        const { key, errors } = sortedBy(true)[0]!;
        const drill = firstRow.getByRole("button", { name: `View ${errors} ${errors === "1" ? "error" : "errors"} for ${key}`, exact: true });
        expect(await firstRow.locator("dl").isVisible()).toBe(false);
        expect(await drill.isVisible()).toBe(true);
        expect(await drill.innerText()).toBe(errors);
        expect(await drill.locator("..").innerText()).toBe(`Errors ${errors}`);
        expect(await page.evaluate(() => document.documentElement.scrollWidth), "no page sideways scroll at 390").toBeLessThanOrEqual(390);
        expect(await shortTargets(page, 44), "targets under 44 px at 390").toEqual([]);
        await firstMetrics.click();
      }
      expect(await axeSheet(page), "axe serious/critical with the table sorted").toEqual([]);
      await showBelowHeader(page, breakdown);
      await shot(page, width, "table-sorted", PREFIX);
      if (width === 390) {
        await firstMetrics.click();
        await direction.click();
        expect(await direction.innerText()).toBe("Ascending");
      } else {
        await sortErrors.click();
        expect(await sortErrors.locator("..").getAttribute("aria-sort")).toBe("ascending");
        expect(await sortErrors.innerText()).toBe("Errors ↑");
      }
      await expect.poll(() => rowErrors(page), { timeout: 5_000, message: "fewest errors first" }).toEqual(sortedBy(false));

      // One floating read-out on the hovered plot; every plot shows the same crosshair.
      const hovered = [2, 1, 3, 0, 4].find((at) => data.buckets[at]!.total.runs > 0)!;
      const plot = page.locator(testid("monitor-plot-runs"));
      await plot.scrollIntoViewIfNeeded();
      const box = (await plot.boundingBox())!;
      await plot.hover({ position: { x: (box.width * (hovered + 0.5)) / data.buckets.length, y: box.height / 2 } });
      const bucket = data.buckets[hovered]!;
      await checkTooltip(page, "runs", dayInterval(bucket), [`Runs: ${runsWords(bucket.total.runs)}`]);
      expect(await page.locator(`${SHEET} [data-crosshair]`).count(), "one crosshair line per plot")
        .toBe(CHART_IDS.length - 1 + data.total.feedback.length);
      expect(await overflowing(page), "no chart's figure runs wider than its box with the crosshair on").toEqual([]);
      await shot(page, width, "crosshair", PREFIX);

      // The charts share one tab stop. Up/Down switches the plot; Home/Right changes the bucket.
      await page.mouse.move(1, 1);
      await expect.poll(() => page.locator(`${SHEET} [data-crosshair]`).count(), { timeout: 5_000 }).toBe(0);
      const tabStops = page.locator(`${SHEET} [data-monitor-plot][tabindex="0"]`);
      expect(await tabStops.count()).toBe(1);
      expect(await tabStops.getAttribute("data-testid")).toBe("monitor-plot-runs");
      await plot.focus();
      await page.keyboard.press("Home");
      await page.keyboard.press("ArrowRight");
      const second = data.buckets[1]!;
      await checkTooltip(page, "runs", dayInterval(second), [`Runs: ${second.total.runs === 0 ? "no runs" : runsWords(second.total.runs)}`]);
      await page.keyboard.press("ArrowDown");
      expect(await active(page)).toBe("monitor-plot-errors");
      const errorWords = second.total.runs === 0 ? "no runs" : second.total.errorRate === null ? "no finished runs"
        : `${rate(second.total.errors, second.total.finished)} (${count(second.total.errors)} of ${count(second.total.finished)} finished ${second.total.finished === 1 ? "run" : "runs"})`;
      await checkTooltip(page, "errors", dayInterval(second), [`Error rate: ${errorWords}`]);
      await page.keyboard.press("ArrowUp");
      expect(await active(page)).toBe("monitor-plot-runs");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      expect(await active(page)).toBe("monitor-plot-latency");
      expect(await tabStops.count()).toBe(1);
      expect(await tabStops.getAttribute("data-testid")).toBe("monitor-plot-latency");
      await checkTooltip(page, "latency", dayInterval(second), second.total.runs === 0 ? ["Latency: no runs"]
        : second.total.latency.timed === 0 ? ["Latency: no timed runs"]
        : (["p50", "p95", "p99"] as const).map((label) => `${label}: ${ms(second.total.latency[`${label}Ms`]!)}`));
      expect(await axeSheet(page), "axe serious/critical with the crosshair on").toEqual([]);
      expect(await overflowing(page), "no chart's figure runs wider than its box with the crosshair on by keys").toEqual([]);
      await showBelowHeader(page, page.locator(testid("monitor-chart-latency")));
      await shot(page, width, "crosshair-keys", PREFIX);
      await page.keyboard.press("Enter");
      expect(await page.locator(`${SHEET} [data-held-band]`).count()).toBeGreaterThan(0);
      await page.keyboard.press("Escape");
      await expect.poll(() => page.locator(`${SHEET} [data-crosshair]`).count(), { timeout: 5_000, message: "Escape clears the held bucket" }).toBe(0);
      expect(await page.locator(`${SHEET} [role="tooltip"]`).count()).toBe(0);
      expect(await page.locator(SHEET).isVisible(), "the first Escape leaves the Monitor open").toBe(true);
      expect(await active(page)).toBe("monitor-plot-latency");
      await page.keyboard.press("Home");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowDown");
      const tokenWords = (n: number) => `${count(n)} ${n === 1 ? "token" : "tokens"}`;
      await checkTooltip(page, "tokens", dayInterval(second), second.total.runs === 0 ? ["Tokens: no runs"] : [
        `Input: ${tokenWords(second.total.tokens.input)}`, `Output: ${tokenWords(second.total.tokens.output)}`
      ]);
      await page.keyboard.press("ArrowDown");
      const cost = second.total.cost;
      const chartCost = (usd: number) => `$${usd === 0 || usd >= 1 ? usd.toFixed(2)
        : Number(usd.toPrecision(3)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 20 })}`;
      const unpriced = cost.unpricedCalls === 0 ? "" : `, ${count(cost.unpricedCalls)} unpriced ${cost.unpricedCalls === 1 ? "call" : "calls"}`;
      await checkTooltip(page, "cost", dayInterval(second), [second.total.runs === 0 ? "Cost: no runs" : cost.usd === null ? "Priced cost: no priced calls"
        : `Priced cost: ${chartCost(cost.usd)}${unpriced}`]);
      await page.locator(testid("monitor-plot-cost")).blur();
      await expect.poll(() => page.locator(`${SHEET} [data-crosshair]`).count(), { timeout: 5_000 }).toBe(0);

      // Each feedback key has its own tooltip and plot, ordered by the server's score counts.
      const keys = data.total.feedback;
      expect(keys.map((key) => key.key).sort(), "the seed's feedback keys").toEqual(["accuracy", "helpful", "quality"]);
      const keyed = keys.map((key, at) => ({ key, at })).sort((a, b) => b.key.count - a.key.count || a.at - b.at).map(({ key }) => key);
      expect(await page.locator(`${testid("monitor-chart-feedback")} [data-legend]`).count()).toBe(0);
      const firstFeedback = page.locator(testid("monitor-plot-feedback-1"));
      await firstFeedback.focus();
      await page.keyboard.press("Home");
      const meanWords = (item: { mean: number; count: number } | undefined) => item === undefined ? "no scores" : `mean ${item.mean.toFixed(2)} over ${count(item.count)} ${item.count === 1 ? "score" : "scores"}`;
      const firstBucket = data.buckets[0]!;
      for (const [index, key] of keyed.entries()) {
        if (index !== 0) await page.keyboard.press("ArrowDown");
        await checkTooltip(page, `feedback-${index + 1}`, dayInterval(firstBucket), [firstBucket.total.runs === 0 ? "Feedback: no runs"
          : `${key.key}: ${meanWords(firstBucket.total.feedback.find((item) => item.key === key.key))}`]);
        expect(await overflowing(page), "the feedback tooltip fits inside its figure").toEqual([]);
        if (index === 0) await shot(page, width, "feedback", PREFIX);
      }
      await page.locator(testid(`monitor-plot-feedback-${keyed.length}`)).blur();
      await expect.poll(() => page.locator(`${SHEET} [data-crosshair]`).count(), { timeout: 5_000 }).toBe(0);

      // Each key's own plot and value axis, with the range the server's bucket means for that key span.
      expect(await page.locator(`${SHEET} [data-testid^="monitor-panel-feedback-"]`).count(), "a panel per key").toBe(keyed.length);
      expect(await page.locator(testid("monitor-plot-feedback")).count(), "no single feedback plot").toBe(0);
      expect(await page.locator(testid("monitor-axis-feedback")).count(), "no single feedback axis").toBe(0);
      for (const [at, key] of keyed.entries()) {
        const n = String(at + 1);
        const means = data.buckets.map((bucket) => bucket.total.feedback.find((item) => item.key === key.key)?.mean).filter((mean): mean is number => mean !== undefined);
        const low = Math.min(...means), high = Math.max(...means);
        const range = `${key.key}: mean per bucket from ${low.toFixed(2)} to ${high.toFixed(2)}`;
        expect(await words(page, testid(`monitor-axis-feedback-${n}`)), `${key.key}'s axis words state its own range`)
          .toBe(low >= 0 && high <= 1 ? `${range}, on a 0 to 1 axis` : `${range}; axis fitted to this key's scores (the server sends no score range)`);
        const panel = testid(`monitor-panel-feedback-${n}`);
        expect(await words(page, `${panel} > p:first-child`), `${key.key}'s window mean as the server read it`)
          .toBe(`${key.key} window mean ${key.mean.toFixed(2)} over ${count(key.count)} ${key.count === 1 ? "score" : "scores"}`);
        expect(await page.locator(`${panel} [data-mean]`).count(), `${key.key} draws its window mean`).toBe(1);
        expect(await page.locator(`${panel} [data-series]`).count(), `${key.key} draws one line`).toBe(1);
        const ticks = (await page.locator(`${panel} [data-tick="y"]`).allInnerTexts()).map(Number);
        if (low >= 0 && high <= 1) expect(ticks, `${key.key} sits on 0 to 1`).toEqual([0, 0.25, 0.5, 0.75, 1]);
        else expect(Math.max(...ticks), `${key.key}'s axis reaches its highest mean`).toBeGreaterThanOrEqual(high);
      }
      const quality = keyed.findIndex((key) => key.key === "quality") + 1;
      expect(await words(page, testid(`monitor-axis-feedback-${String(quality)}`)), "the 1 to 5 rating is not on the 0 to 1 axis").toContain("axis fitted");
      await page.locator(testid(`monitor-panel-feedback-${String(keyed.length)}`)).scrollIntoViewIfNeeded();
      if (width === 390) expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(page, width, "feedback-keys", PREFIX);

      // A partial bucket: the window starts at 12:00 UTC of the first seeded day, so the server's first day bucket is cut.
      const partial = await chooseWindow(page, real, PARTIAL, "ready");
      expect(partial.window.bucket).toBe("day");
      expect(partial.buckets[0]!.start, "the first bucket starts before the window").toBe(instant(SEEDED.since));
      const cutDay = dayWords(partial.buckets[0]!.start);
      expect(await words(page, testid("monitor-partial")), "the sheet says once which bucket is partial")
        .toBe(`${cutDay} is partial: counted from ${monthDay(PARTIAL.since)}, 12:00.`);
      for (const id of CHART_IDS) {
        const plots = await page.locator(`${testid(`monitor-chart-${id}`)} [data-monitor-plot]`).count();
        expect(plots, `${id}'s plots`).toBe(id === "feedback" ? partial.total.feedback.length : 1);
        expect(await page.locator(`${testid(`monitor-chart-${id}`)} [data-partial-band]`).count(), `${id} shades the partial bucket in each plot`).toBe(plots);
        expect(await page.locator(`${testid(`monitor-chart-${id}`)} [data-partial-label]`).allInnerTexts(), `${id} labels it`).toEqual(Array.from({ length: plots }, () => "partial"));
      }
      expect(await page.locator(`${SHEET} [data-testid^="monitor-partial-"]`).count(), "no chart repeats the note").toBe(0);
      if (width === 390) expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.locator(testid("monitor-until")).blur();
      await page.locator(testid("monitor-partial")).scrollIntoViewIfNeeded();
      await shot(page, width, "partial", PREFIX);
      await chooseWindow(page, real, SEEDED, "ready");

      // By model: a run that called two models counts under each, which the note under the table says.
      let before = real.answers.length;
      await page.locator(testid("monitor-by")).selectOption({ label: "Model" });
      const byModel = await answered(real, before);
      await waitState(page, "ready");
      expect(byModel.window.by).toBe("model");
      expect([...groupRuns(byModel).keys()].sort()).toEqual(["seed:unpriced-local", "vertex-maas:zai-org/glm-5-maas", "vertex:gemini-3.5-flash"]);
      expect(await value(page, "runs")).toBe(count(byModel.total.runs));
      await tableTotal(page, byModel, width);
      expect((await rows(page)).map(({ key, runs }) => [key, runs]).sort()).toEqual([...groupRuns(byModel)].map(([key, runs]) => [key, count(runs)]).sort());
      expect([...groupRuns(byModel).values()].reduce((sum, runs) => sum + runs, 0), "rows add up to more runs than the total").toBeGreaterThan(byModel.total.runs);
      await page.locator(testid("monitor-table-model-note")).scrollIntoViewIfNeeded();
      expect(await words(page, testid("monitor-table-model-note"))).toContain("counted under each");
      await shot(page, width, "by-model", PREFIX);

      const model = "seed:unpriced-local";
      const modelRow = breakdownRow(page, model);
      const modelAction = modelRow.getByRole("button", { name: `View runs for ${model}`, exact: true });
      const modelCounts = groupSums(byModel).get(model)!;
      const modelScope = { since: byModel.window.since, end: byModel.window.until, zone: byModel.window.zone, model };
      const modelDialog = await openScopedRuns(page, () => modelAction.click(), { ...modelScope, total: modelCounts.runs });
      await shot(page, width, "view-runs-model", PREFIX);
      await backToMonitor(page, modelDialog, modelAction);

      if (width === 390) await modelRow.locator("summary").click();
      const modelErrors = modelRow.getByRole("button", {
        name: `View ${count(modelCounts.errors)} ${modelCounts.errors === 1 ? "error" : "errors"} for ${model}`, exact: true
      });
      const modelErrorDialog = await openScopedRuns(page, () => modelErrors.click(), { ...modelScope, total: modelCounts.errors, errorsOnly: true });
      const modelStatus = modelErrorDialog.getByTestId("runs-status");
      const allModelRuns = await openScopedRuns(page, async () => { await modelStatus.selectOption(""); }, { ...modelScope, total: modelCounts.runs });
      await backToMonitor(page, allModelRuns, modelErrors);
      await modelRow.getByRole("button", { name: `Show only ${model}`, exact: true }).click();
      expect(await words(page, testid("monitor-focus-runs"))).toBe(`View ${runsWords(modelCounts.runs)}`);
      await page.locator(testid("monitor-focus-back")).click();

      before = real.answers.length;
      await page.locator(testid("monitor-by")).selectOption({ label: "Entry" });
      await answered(real, before);
      await waitState(page, "ready");

      // Groups cut, from the server: 120 entries in one day's bucket, of which it keeps 100.
      const cut = await chooseWindow(page, real, CUT, "ready");
      expect(cut.buckets.length).toBe(1);
      expect(cut.buckets[0]!.groupsCut, "the server cut the bucket's groups").toBe(true);
      expect(cut.buckets[0]!.groups.length).toBe(100);
      expect(cut.total.runs).toBe(120);
      expect(await value(page, "runs")).toBe(count(cut.total.runs));
      expect(await words(page, testid("monitor-groups-cut"))).toBe(GROUPS_CUT_WORDS);
      expect(await words(page, testid("monitor-table-groups-cut"))).toBe(GROUPS_CUT_NOTE("1"));
      await tableTotal(page, cut, width);
      if (width === 1440) {
        expect(await page.locator(`${testid("monitor-table")} thead th`).first().evaluate((th) => getComputedStyle(th).position)).toBe("sticky");
        await showBelowHeader(page, breakdown);
        expect(await page.locator(SHEET).evaluate((element) => element.scrollTop), "the sheet scrolled to the table").toBeGreaterThan(100);
        const head = page.locator(testid("monitor-head"));
        const close = head.getByRole("button", { name: "Close", exact: true });
        const range = head.getByTestId("monitor-subtitle");
        expect(await head.getByRole("heading", { name: "Monitor", exact: true }).isVisible()).toBe(true);
        expect(await range.innerText()).toBe(`${dayWords(cut.window.since)} – ${dayWords(cut.window.until)} · your time, UTC`);
        await inViewport(head, page);
        await inViewport(range, page);
        const box = await inViewport(close, page);
        expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("data-testid"),
          { x: box.x + box.width / 2, y: box.y + box.height / 2 }), "Close is not covered").toBe("monitor-close");
        await inViewport(table, page);
        await shot(page, width, "pinned-header", PREFIX);
      }
      for (let shown = 20; shown < cut.buckets[0]!.groups.length; shown += 20) {
        expect(await rows(page)).toHaveLength(shown);
        const more = page.locator(testid("monitor-table-more"));
        expect(await more.innerText()).toBe(`Show ${Math.min(20, cut.buckets[0]!.groups.length - shown)} more`);
        await more.click();
      }
      expect((await rows(page)).map(({ key, runs }) => [key, runs]).sort()).toEqual([...groupRuns(cut)].map(([key, runs]) => [key, count(runs)]).sort());
      expect(await page.locator(testid("monitor-table-more")).count()).toBe(0);
      if (width === 390) expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.locator(testid("monitor-groups-cut")).scrollIntoViewIfNeeded();
      await shot(page, width, "groups-cut", PREFIX);
      const cutNote = page.locator(testid("monitor-table-groups-cut"));
      await page.getByRole("button", { name: "Go to breakdown", exact: true }).click();
      await expect.poll(() => cutNote.evaluate((note) => document.activeElement === note)).toBe(true);
      const noteBox = await inViewport(cutNote, page);
      const headBox = await inViewport(page.locator(testid("monitor-head")), page);
      expect(noteBox.y).toBeGreaterThanOrEqual(headBox.y + headBox.height);
      if (width === 1440) await table.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await shot(page, width, "groups-cut-note", PREFIX);

      // An empty window, from the server.
      const none = await chooseWindow(page, real, NONE, "empty");
      expect(none.total.runs).toBe(0);
      expect(await words(page, testid("monitor-empty"))).toContain("No runs in this range.");
      expect(await words(page, testid("monitor-empty-7d"))).toBe("Show last 7 days");
      expect(await words(page, testid("monitor-empty-30d"))).toBe("Show last 30 days");
      await page.locator(SHEET).evaluate((element) => { element.scrollTop = 0; });
      await shot(page, width, "empty", PREFIX);
      before = real.answers.length;
      await page.locator(testid("monitor-empty-7d")).click();
      const fromEmpty = await answered(real, before);
      await waitState(page, "ready");
      expect(Date.parse(fromEmpty.window.until) - Date.parse(fromEmpty.window.since)).toBe(7 * DAY);
      expect(await value(page, "runs")).toBe(count(fromEmpty.total.runs));

      // Back to the seeded days; then one read fails (answered 500 by the route, not the server) and Retry reads the server.
      await chooseWindow(page, real, SEEDED, "ready");
      real.next({ kind: "fail" });
      let asked = real.asked.length;
      before = real.answers.length;
      await page.locator(testid("monitor-by")).selectOption({ label: "Status" });
      await waitState(page, "error");
      expect(real.asked.length).toBe(asked + 1);
      expect(real.answers.length, "the route made the 500 without calling the server").toBe(before);
      expect(await page.locator(testid("monitor-error")).getAttribute("role")).toBe("alert");
      expect(await words(page, testid("monitor-error"))).toContain(ERROR_WORDS);
      if (width === 390) expect(await shortTargets(page, 44), "targets under 44 px at 390").toEqual([]);
      await shot(page, width, "error", PREFIX);
      before = real.answers.length;
      await page.locator(testid("monitor-retry")).click();
      const byStatus = await answered(real, before);
      await waitState(page, "ready");
      expect(await active(page)).toBe("monitor-status");
      expect(byStatus.window.by).toBe("status");
      expect(byStatus.total.runs).toBe(50);
      expect(await value(page, "runs")).toBe(count(byStatus.total.runs));
      expect(Object.fromEntries((await rows(page)).map((row) => [row.key, row.runs])), "rows by status as the server counted them")
        .toEqual(Object.fromEntries([...groupRuns(byStatus)].map(([key, runs]) => [key, count(runs)])));

      // A deployment's refusal: omega dev has no authorization table, so the route answers with omega serve's 403.
      real.next({ kind: "refuse" });
      asked = real.asked.length;
      before = real.answers.length;
      await page.locator(testid("monitor-by")).selectOption({ label: "Entry" });
      await waitState(page, "error");
      expect(real.asked.length).toBe(asked + 1);
      expect(real.answers.length, "the route made the 403 without calling the server").toBe(before);
      const refused = await words(page, testid("monitor-error"));
      expect(refused).toContain(DEPLOYMENT_REFUSAL_WORDS);
      const owner = page.locator(testid("monitor-error")).getByText("Details for the owner", { exact: true });
      expect(refused).not.toContain("runs:read");
      expect(await owner.locator("..").locator("p").isVisible()).toBe(false);
      expect(await page.locator(testid("monitor-retry")).isVisible(), "Retry is in sight").toBe(true);
      expect(await axeSheet(page), "axe serious/critical in the refused sheet").toEqual([]);
      await shot(page, width, "refused", PREFIX);
      await owner.click();
      expect(await owner.locator("..").locator("p").innerText()).toBe("In the deployment's authorization, give runs:read a filter or add a getRunAnalytics handler.");
      await shot(page, width, "owner-details", PREFIX);
      before = real.answers.length;
      await page.locator(testid("monitor-retry")).click();
      const again = await answered(real, before);
      await waitState(page, "ready");
      expect(await active(page)).toBe("monitor-status");
      expect(again.window.by).toBe("entry");
      expect(await value(page, "runs")).toBe(count(again.total.runs));
      expect(await page.locator(testid("monitor-error")).count(), "the refusal is gone").toBe(0);
      await page.locator(SHEET).evaluate((element) => { element.scrollTop = 0; });
      await shot(page, width, "refused-retry", PREFIX);

      // The 24 hours preset, then 5 min: the server is asked for 5-minute buckets over the last 24 hours (no seeded runs there).
      before = real.answers.length;
      await page.locator(testid("monitor-range-24h")).click();
      const lastDay = await answered(real, before);
      await waitState(page, "empty");
      expect(lastDay.window.bucket, "the 24 hours preset is per hour").toBe("hour");
      expect(await page.locator(testid("monitor-range-24h")).getAttribute("aria-checked")).toBe("true");
      expect(await page.locator(testid("monitor-range-custom")).count(), "a preset window is not marked Custom").toBe(0);
      before = real.answers.length;
      await page.locator(testid("monitor-bucket-5m")).click();
      const fiveMinutes = await answered(real, before);
      await waitState(page, "empty");
      expect(fiveMinutes.window.bucket, "the server's answer is per 5 minutes").toBe("5m");
      expect([fiveMinutes.window.since, fiveMinutes.window.until], "the same window").toEqual([lastDay.window.since, lastDay.window.until]);
      expect(real.answers[real.answers.length - 1]!.url.searchParams.get("bucket")).toBe("5m");
      expect(await words(page, testid("monitor-bucket-5m"))).toBe("5 min");
      for (const [bucket, on] of [["5m", "true"], ["hour", "false"], ["day", "false"]] as const) {
        expect(await page.locator(testid(`monitor-bucket-${bucket}`)).getAttribute("aria-checked"), `${bucket} checked`).toBe(on);
      }
      expect(await words(page, testid("monitor-subtitle"))).toMatch(/ · your time, UTC$/);
      if (width === 390) {
        expect(await page.evaluate(() => document.documentElement.scrollWidth), "no page sideways scroll at 390").toBeLessThanOrEqual(390);
        expect(await shortTargets(page, 44), "targets under 44 px at 390").toEqual([]);
      }
      expect(fiveMinutes.total.runs).toBe(0);
      expect(fiveMinutes.buckets).toHaveLength(288);
      expect(fiveMinutes.buckets.every(({ start, end }) => Date.parse(end) - Date.parse(start) === 5 * 60_000)).toBe(true);
      expect(await axeSheet(page), "axe serious/critical per 5 minutes").toEqual([]);
      await page.locator(SHEET).evaluate((element) => { element.scrollTop = 0; });
      await shot(page, width, "bucket-5m", PREFIX);

      expect(real.asked.every((item) => item.authorization?.startsWith("Bearer ")), "every analytics request carries the token").toBe(true);
      clean(watched);
    }, 180_000);

    it("Split by Entry: drawn groups, stable colours, legend keys, and a drill from the legend or the table", async () => {
      const { watched, page, real, data } = await openSeeded(width);
      const sums = groupSums(data);
      const entries = [...sums.keys()].sort();
      expect(entries).toEqual(["refunds", "summarize", "triage"]);
      const byName = (a: string, b: string) => a.localeCompare(b, "en");
      const byRuns = [...entries].sort((a, b) => sums.get(b)!.runs - sums.get(a)!.runs || byName(a, b));
      const byErrors = [...entries].sort((a, b) => sums.get(b)!.errors - sums.get(a)!.errors || sums.get(b)!.runs - sums.get(a)!.runs || byName(a, b));
      const named = [...entries].sort(byName);
      const legend = testid("monitor-split-legend");
      const entry = (key: string) => `${legend} li[data-split-group="${key}"]`;
      const drawnKeys = async () => {
        const plots = await plotSeries(page);
        expect(plots.length, "every plot").toBe(CHART_IDS.length - 1 + data.total.feedback.length);
        const keys = plots.map((item) => item.series.map((id) => id.slice(id.lastIndexOf(":") + 1)).sort());
        for (const [at, item] of keys.entries()) expect(item, `${plots[at]!.plot} draws the same lines as the runs plot`).toEqual(keys[0]);
        return keys[0]!;
      };
      /** The runs read-out at the first bucket with runs: one line per drawn group, the server's runs for it in that bucket. */
      const runsReadout = async (keys: readonly string[]) => {
        const at = data.buckets.findIndex((bucket) => bucket.total.runs > 0);
        const plot = await focusBucket(page, "runs", at);
        const bucket = data.buckets[at]!;
        await checkTooltip(page, "runs", dayInterval(bucket), keys.map((key) => `${key}: ${runsWords(bucket.groups.find((group) => group.key === key)?.runs ?? 0)}`));
        await plot.blur();
      };

      // Split by Entry: the query is by entry already, so the server is asked nothing new; a line per entry on every chart.
      expect(await words(page, testid("monitor-status")), "Split by None: the grouping is the table's").toMatch(/, per day, no split\.$/);
      const feedbackScope = page.locator(testid("monitor-axis-feedback"));
      expect(await feedbackScope.count()).toBe(0);
      let asked = real.asked.length;
      await page.locator(testid("monitor-by")).selectOption({ label: "Entry" });
      await page.locator(legend).waitFor({ timeout: 5_000 });
      expect(real.asked.length, "Split by Entry asks the server nothing new").toBe(asked);
      if (width === 390) {
        const summary = page.locator(testid("monitor-split-summary"));
        const body = page.locator(`${legend} #monitor-split-body`);
        expect(await page.locator(`${legend} h3`).count()).toBe(0);
        expect(await summary.getAttribute("aria-controls")).toBe("monitor-split-body");
        expect(await summary.getAttribute("aria-expanded")).toBe("false");
        expect(await body.isVisible()).toBe(false);
        await expandLegend(page);
        expect(await summary.getAttribute("aria-expanded")).toBe("true");
        expect(await body.isVisible()).toBe(true);
      } else {
        expect(await words(page, `${legend} h3`)).toBe("Lines by entry");
      }
      expect(await words(page, `${legend} #monitor-split-help`)).toBe(
        "Error ranking: groups with 5+ runs first. Smaller groups fill open spots. Checkboxes draw or hide chart lines. Filter to this applies to the whole Monitor.");
      expect((await page.locator(testid("monitor-status")).textContent() ?? "").trim()).toMatch(/, per day, split by entry\.$/);
      // Ordered by errors to start: the entry with the most errors in the server's answer is listed first and drawn.
      expect(await page.locator(testid("monitor-split-sort-errors")).getAttribute("aria-pressed"), "Errors is the starting order").toBe("true");
      expect(await page.locator(`${legend} [data-testid^="monitor-split-sort-"]`).evaluateAll((items) => items.map((item) => item.textContent?.trim())),
        "the order buttons").toEqual(["Errors", "Runs", "Name"]);
      expect(await legendKeys(page), "the legend by errors, as the server's buckets add up").toEqual(byErrors);
      expect(sums.get(byErrors[0]!)!.errors, "the most errors in the server's answer").toBe(Math.max(...[...sums.values()].map((sum) => sum.errors)));
      expect((await legendKeys(page))[0], "the entry with the most errors is listed first").toBe(byErrors[0]);
      for (const key of entries) {
        const sum = sums.get(key)!;
        expect(await words(page, entry(key)), `${key}'s runs and errors as the server's buckets add up`)
          .toBe(`${key} ${runsWords(sum.runs)} · ${count(sum.errors)} ${sum.errors === 1 ? "error" : "errors"} Filter to this`);
        expect(await page.locator(`${entry(key)} [data-testid="monitor-split-toggle"]`).getAttribute("aria-label")).toBe(`Draw ${key}`);
        expect(await page.locator(`${entry(key)} [data-testid="monitor-split-only"]`).getAttribute("aria-label")).toBe(`Filter to this: ${key} across Monitor`);
      }
      expect(await page.locator(testid("monitor-split-more")).count(), "every entry is drawn").toBe(0);
      const colours = await legendColours(page);
      expect(new Set(Object.values(colours)).size).toBe(entries.length);
      for (const id of CHART_IDS) {
        const item = page.locator(`${testid(`monitor-chart-${id}`)} [data-legend] li`);
        expect((await item.allInnerTexts()).map((text) => text.trim())).toEqual(byErrors);
        expect(await item.locator("svg line").evaluateAll((lines) => lines.map((line) => getComputedStyle(line).stroke)))
          .toEqual(byErrors.map((key) => colours[key]));
      }
      expect(await drawnKeys(), "a line per entry on every chart").toEqual(entries);
      expect(await words(page, testid("monitor-chart-latency")), "latency draws each entry's p95").toContain("Latency p95");
      expect(await feedbackScope.isVisible()).toBe(true);
      expect(await feedbackScope.innerText()).toBe("Window means and score counts cover all runs in this window.");
      expect(await words(page, `${SHEET} #monitor-feedback-summary`)).toMatch(/^All runs: Feedback /);
      // The read-out lists the lines in the order they were picked: the most errors first.
      await runsReadout(byErrors);
      for (const [order, on] of [["errors", "true"], ["runs", "false"], ["name", "false"]] as const) {
        expect(await page.locator(testid(`monitor-split-sort-${order}`)).getAttribute("aria-pressed"), `${order} pressed`).toBe(on);
      }
      if (width === 390) {
        expect(await page.evaluate(() => document.documentElement.scrollWidth), "no page sideways scroll at 390").toBeLessThanOrEqual(390);
        expect(await shortTargets(page, 44), "targets under 44 px at 390").toEqual([]);
      }
      expect(await axeSheet(page), "axe serious/critical with the split legend").toEqual([]);
      await showBelowHeader(page, page.locator(legend));
      await shot(page, width, "split-entry", PREFIX);

      // One line hidden with its checkbox: every chart leaves it out, the legend keeps it, the read-out drops it.
      // The entry with the fewest runs (every feedback key keeps a line from the others).
      const hidden = byRuns[byRuns.length - 1]!;
      await page.locator(`${entry(hidden)} [data-testid="monitor-split-toggle"]`).uncheck();
      expect(await page.locator(`${entry(hidden)} [data-testid="monitor-split-toggle"]`).isChecked()).toBe(false);
      expect(await drawnKeys(), `${hidden} is drawn on no chart`).toEqual(entries.filter((key) => key !== hidden));
      expect(await legendKeys(page), "the legend keeps the hidden entry").toEqual(byErrors);
      expect(await legendColours(page)).toEqual(colours);
      await runsReadout(byErrors.filter((key) => key !== hidden));
      await showBelowHeader(page, page.locator(legend));
      await shot(page, width, "split-hidden", PREFIX);

      // Ordered by name: the entries' order changes, each keeps its line.
      await page.locator(testid("monitor-split-sort-name")).click();
      expect(await page.locator(testid("monitor-split-sort-name")).getAttribute("aria-pressed")).toBe("true");
      expect(await page.locator(testid("monitor-split-sort-errors")).getAttribute("aria-pressed")).toBe("false");
      expect(await page.locator(testid("monitor-split-sort-runs")).getAttribute("aria-pressed")).toBe("false");
      expect(await legendKeys(page), "the legend by name").toEqual(named);
      expect(await drawnKeys(), "ordering changes no line").toEqual(entries.filter((key) => key !== hidden));
      expect(await legendColours(page), "sorting keeps each group colour").toEqual(colours);
      const chartLegend = page.locator(`${testid("monitor-chart-runs")} [data-legend] li`);
      const visibleByName = named.filter((key) => key !== hidden);
      expect(await chartLegend.allInnerTexts(), "chart keys follow Order by").toEqual(visibleByName);
      expect(await chartLegend.locator("svg line").evaluateAll((lines) => lines.map((line) => getComputedStyle(line).stroke)))
        .toEqual(visibleByName.map((key) => colours[key]));
      await runsReadout(visibleByName);
      await showBelowHeader(page, page.locator(legend));
      await shot(page, width, "split-sorted", PREFIX);

      // Keys: Tab reaches each order button, each checkbox and each Filter to this; Enter and Space work them.
      await page.locator(testid("monitor-split-sort-errors")).focus();
      await page.keyboard.press("Tab");
      expect(await active(page)).toBe("monitor-split-sort-runs");
      await page.keyboard.press("Enter");
      await expect.poll(() => legendKeys(page), { timeout: 5_000, message: "Enter orders by runs" }).toEqual(byRuns);
      await page.keyboard.press("Tab");
      expect(await active(page)).toBe("monitor-split-sort-name");
      await page.keyboard.press("Space");
      await expect.poll(() => legendKeys(page), { timeout: 5_000, message: "Space orders by name" }).toEqual(named);
      const reached: string[] = [];
      for (let step = 0; step < named.length * 2; step++) { await page.keyboard.press("Tab"); reached.push(await active(page)); }
      expect(reached, "Tab reaches each entry's checkbox and Filter to this").toEqual(named.flatMap((key) => [`monitor-split-toggle@${key}`, `monitor-split-only@${key}`]));
      for (let step = reached.length - 1; step > reached.indexOf(`monitor-split-toggle@${hidden}`); step--) await page.keyboard.press("Shift+Tab");
      expect(await active(page)).toBe(`monitor-split-toggle@${hidden}`);
      await page.keyboard.press("Space");
      await expect.poll(() => page.locator(`${entry(hidden)} [data-testid="monitor-split-toggle"]`).isChecked(), { timeout: 5_000, message: "Space draws the line again" }).toBe(true);
      expect(await drawnKeys()).toEqual(entries);

      // Filter to this, by Enter: the sheet for that entry alone, its totals summed from its groups in the server's buckets.
      const checkAlone = async (key: string) => {
        const sum = sums.get(key)!;
        await page.locator(testid("monitor-focus")).waitFor({ timeout: 5_000 });
        expect(await words(page, `${testid("monitor-focus")} > span`), "the bar says which entry, and its share of the runs")
          .toBe(`Showing only entry ${key}: ${count(sum.runs)} of ${runsWords(data.total.runs)}.`);
        expect(await words(page, testid("monitor-focus-back"))).toBe("Show every entry");
        expect(await active(page), "focus is on the way back").toBe("monitor-focus-back");
        expect(await value(page, "runs"), "Runs is the entry's runs").toBe(count(sum.runs));
        expect(await value(page, "error-rate"), "Error rate is the entry's").toBe(rate(sum.errors, sum.finished));
        expect(await value(page, "tokens"), "Tokens is the entry's").toBe(count(sum.tokens));
        expect(await words(page, `${testid("monitor-stat-latency")} dt`)).toBe("Latency");
        expect(await value(page, "latency"), "the drill labels its slowest run instead of window percentiles").toBe(`Slowest run ${statDuration(sum.maxMs)}`);
        if (sum.priced) expect(await exactCost(page), "the exact cost is the entry's sum").toBe(Number(sum.pico) / 1e12);
        expect((await page.locator(testid("monitor-status")).textContent() ?? "").trim()).toMatch(new RegExp(`^Showing ${runsWords(sum.runs)} created .*, only ${key}\\.$`));
        expect(await page.locator(legend).count(), "no split legend for one entry").toBe(0);
        expect(await page.locator(`${testid("monitor-table")} [data-monitor-breakdown-row][aria-current="true"] [data-testid="monitor-row-pick"]`).getAttribute("data-key"), "its row is marked").toBe(key);
        expect(await page.locator(testid("monitor-focus-missing")).count(), "every bucket kept the entry").toBe(0);
        const at = data.buckets.findIndex((bucket) => bucket.total.runs > 0);
        const plot = await focusBucket(page, "runs", at);
        const mine = data.buckets[at]!.groups.find((group) => group.key === key)?.runs ?? 0;
        await checkTooltip(page, "runs", dayInterval(data.buckets[at]!), [`Runs: ${mine === 0 ? "no runs" : runsWords(mine)}`]);
        const ink = await plot.locator("[data-series], [data-bar]").first().evaluate((mark) => {
          const style = getComputedStyle(mark);
          return mark.hasAttribute("data-bar") ? style.fill : style.stroke;
        });
        expect(ink, "the drilled group keeps its colour").toBe(colours[key]);
        await plot.blur();
        if (width === 390) {
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
          expect(await shortTargets(page, 44), "targets under 44 px at 390").toEqual([]);
        }
        expect(await axeSheet(page), "axe serious/critical with one entry alone").toEqual([]);
        await page.locator(testid("monitor-focus-back")).focus();
      };
      const drilled = byRuns[0]!;
      const toOnly = reached.indexOf(`monitor-split-only@${drilled}`) - reached.indexOf(`monitor-split-toggle@${hidden}`);
      for (let step = 0; step < Math.abs(toOnly); step++) await page.keyboard.press(toOnly > 0 ? "Tab" : "Shift+Tab");
      expect(await active(page)).toBe(`monitor-split-only@${drilled}`);
      asked = real.asked.length;
      await page.keyboard.press("Enter");
      await checkAlone(drilled);
      expect(real.asked.length, "showing one entry alone asks the server nothing").toBe(asked);
      await showBelowHeader(page, page.locator(testid("monitor-focus")));
      await shot(page, width, "drill", PREFIX);

      // Show every entry, reached with Tab and pressed with Enter: the server's totals, and focus on the legend button that opened the drill.
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      expect(await active(page), "Tab reaches Show every entry").toBe("monitor-focus-back");
      await page.keyboard.press("Enter");
      await expect.poll(() => page.locator(testid("monitor-focus")).count(), { timeout: 5_000 }).toBe(0);
      expect(await value(page, "runs"), "Runs is the server's total again").toBe(count(data.total.runs));
      await latencyTile(page, data);
      expect(await legendKeys(page), "the legend is back as it was").toEqual(named);
      expect(await drawnKeys()).toEqual(entries);
      expect(await active(page), "focus returns to the legend opener").toBe(`monitor-split-only@${drilled}`);
      expect(await page.locator(`${testid("monitor-table")} [data-monitor-breakdown-row][aria-current]`).count()).toBe(0);
      expect(await words(page, testid("monitor-table-pick-hint"))).toBe("Choose an entry to show the charts and totals for it alone.");
      await shot(page, width, "drill-back", PREFIX);

      // From the table: an entry's name shows it alone.
      const picked = byRuns[1]!;
      expect(await page.locator(`${testid("monitor-table")} [data-testid="monitor-row-pick"][data-key="${picked}"]`).getAttribute("aria-label")).toBe(`Show only ${picked}`);
      await page.locator(`${testid("monitor-table")} [data-testid="monitor-row-pick"][data-key="${picked}"]`).click();
      await checkAlone(picked);
      await showBelowHeader(page, page.locator(testid("monitor-focus")));
      await shot(page, width, "drill-table", PREFIX);
      await page.locator(testid("monitor-focus-back")).click();
      await expect.poll(() => active(page), { timeout: 5_000 }).toBe(`monitor-row-pick#${picked}`);
      expect(await value(page, "runs")).toBe(count(data.total.runs));

      // View runs from the single-entry report, keeping the entire Monitor window.
      await breakdownRow(page, picked).getByTestId("monitor-row-pick").click();
      const focusRuns = page.locator(testid("monitor-focus-runs"));
      const { since, until: end, zone } = data.window;
      const queriesBeforeRuns = real.asked.length;
      const runsSheet = await openScopedRuns(page, () => focusRuns.click(), { since, end, entry: picked, zone, total: sums.get(picked)!.runs });
      await shot(page, width, "view-runs", PREFIX);
      await backToMonitor(page, runsSheet, focusRuns);
      expect(await value(page, "runs")).toBe(count(sums.get(picked)!.runs));
      expect(real.asked.length).toBe(queriesBeforeRuns);
      await page.locator(testid("monitor-focus-back")).click();

      // Over the day of 120 entries, the preset takes the top five by error rank and the legend orders them by error count.
      await expandLegend(page);
      await page.locator(testid("monitor-split-sort-errors")).click();
      const cut = await chooseWindow(page, real, CUT, "ready");
      expect(cut.window.by).toBe("entry");
      const cutSums = groupSums(cut);
      const mostErrors = [...cutSums].sort(([a, x], [b, y]) => y.errors - x.errors || y.runs - x.runs || (a < b ? -1 : a > b ? 1 : 0)).map(([key]) => key);
      const qualifies = (key: string) => cutSums.get(key)!.runs >= 5;
      const topByErrorRank = [...mostErrors.filter(qualifies), ...mostErrors.filter((key) => !qualifies(key))].slice(0, 5);
      const topErrorsByCount = mostErrors.filter((key) => topByErrorRank.includes(key));
      expect(cutSums.get(mostErrors[0]!)!.errors, "the day has failed runs").toBeGreaterThan(0);
      await page.locator(legend).waitFor({ timeout: 5_000 });
      expect(await page.locator(testid("monitor-split-sort-errors")).getAttribute("aria-pressed")).toBe("true");
      expect(await legendKeys(page), "the ranked entries, with most errors first in the legend").toEqual(topErrorsByCount);
      expect(await page.locator(`${testid("monitor-plot-runs")} path[data-series]`).count(), "a short window uses bars").toBe(0);
      expect(await page.locator(`${testid("monitor-plot-runs")} [data-bar]`).count()).toBe(5);
      const runsPlot = (await plotSeries(page)).find((item) => item.plot === "monitor-plot-runs")!;
      expect(runsPlot.series.map((id) => id.slice(id.lastIndexOf(":") + 1)).sort(), "those 5 are drawn").toEqual([...topByErrorRank].sort());
      expect(await words(page, testid("monitor-split-more")), "the note says which are drawn")
        .toBe(`5 entries drawn by error rank among returned groups; ${count(cutSums.size - 5)} more are in the table below.`);
      expect(await page.locator(legend).getByRole("button", { name: "Top 5 by errors among returned groups", exact: true }).getAttribute("aria-pressed")).toBe("true");
      if (width === 390) expect(await page.evaluate(() => document.documentElement.scrollWidth), "no page sideways scroll at 390").toBeLessThanOrEqual(390);
      await showBelowHeader(page, page.locator(legend));
      if (width === 390) {
        const plot = (await page.locator(testid("monitor-chart-runs")).boundingBox())!;
        const clipped = plot.y + plot.height + 12 - page.viewportSize()!.height;
        if (clipped > 0) await page.locator(SHEET).evaluate((element, by) => { element.scrollTop += by; }, clipped);
      }
      await shot(page, width, "split-errors", PREFIX);

      // Lines selects a different five entries; Order by only changes their order in the legend.
      const topByRuns = [...cutSums.keys()].sort((a, b) => cutSums.get(b)!.runs - cutSums.get(a)!.runs || byName(a, b)).slice(0, 5);
      const topRunsByErrors = mostErrors.filter((key) => topByRuns.includes(key));
      expect(topRunsByErrors).not.toEqual(topErrorsByCount);
      const linePreset = page.locator(legend).getByRole("button", { name: "Top 5 by runs among returned groups", exact: true });
      await linePreset.click();
      expect(await page.locator(testid("monitor-split-sort-errors")).getAttribute("aria-pressed")).toBe("true");
      expect(await legendKeys(page)).toEqual(topRunsByErrors);
      await page.locator(testid("monitor-split-sort-name")).click();
      expect(await linePreset.getAttribute("aria-pressed")).toBe("true");
      expect(await legendKeys(page)).toEqual([...topByRuns].sort(byName));
      expect(real.asked.every((item) => item.authorization?.startsWith("Bearer ")), "every analytics request carries the token").toBe(true);
      clean(watched);
    }, 180_000);

    it("plots chosen groups by keyboard, and follows a group or bucket to its scoped runs and errors", async () => {
      const { watched, page, real, data } = await openSeeded(width);
      const [first, added] = [...groupRuns(data).keys()].sort();
      if (first === undefined || added === undefined) throw new Error("The fixture needs at least two entries to compare.");
      const plotToggle = (key: string) => breakdownRow(page, key).getByTestId("monitor-row-plot");
      const runsChart = page.locator(testid("monitor-chart-runs"));
      const chartLegend = runsChart.locator("[data-legend] li");
      const chartKeys = () => chartLegend.allInnerTexts();
      const chosenByErrors = (answer: StudioRunAnalytics) => {
        const sums = groupSums(answer);
        return [first, added].sort((a, b) => sums.get(b)!.errors - sums.get(a)!.errors || sums.get(b)!.runs - sums.get(a)!.runs || a.localeCompare(b, "en"));
      };
      const compare = page.locator(testid("monitor-split-legend"));
      const lines = compare.getByRole("group", { name: "Lines", exact: true });
      const order = compare.getByRole("group", { name: "Order the legend by", exact: true });
      const analyticsReads = real.asked.length;
      const toggle = async (key: string, press: "Enter" | "Space", plotted: boolean) => {
        const button = plotToggle(key);
        await button.focus();
        expect(await active(page)).toBe(`monitor-row-plot#${key}`);
        await page.keyboard.press(press);
        expect(await button.getAttribute("aria-pressed")).toBe(String(plotted));
      };
      expect(await plotToggle(first).getAttribute("aria-pressed")).toBe("false");
      expect(await plotToggle(added).getAttribute("aria-pressed")).toBe("false");
      await toggle(first, "Enter", true);
      expect(await chartKeys()).toEqual([first]);
      await toggle(added, "Enter", true);
      expect(await chartKeys()).toEqual(chosenByErrors(data));
      const marks = runsChart.locator("[data-series]");
      expect((await marks.evaluateAll((items) => items.map((item) => item.getAttribute("data-series")))).sort()).toEqual([`runs:${first}`, `runs:${added}`]);
      await expandLegend(page);
      expect(await lines.getByRole("button", { name: "Chosen groups", exact: true }).getAttribute("aria-pressed")).toBe("true");
      expect(await order.getByRole("button", { name: "Errors", exact: true }).getAttribute("aria-pressed")).toBe("true");
      expect(await words(page, testid("monitor-stats-scope"))).toBe("All runs in this window");
      expect(await value(page, "runs")).toBe(count(data.total.runs));
      const plot = await focusBucket(page, "runs", 0);
      const firstBucket = data.buckets[0]!;
      const chosenFigures = chosenByErrors(data).map((key) => `${key}: ${runsWords(firstBucket.groups.find((group) => group.key === key)!.runs)}`);
      await checkTooltip(page, "runs", dayInterval(firstBucket), chosenFigures);
      await showBelowHeader(page, compare);
      await shot(page, width, "compare-chosen", PREFIX);
      await plot.blur();
      await toggle(added, "Space", false);
      expect(await chartKeys()).toEqual([first]);
      expect(await marks.count()).toBe(1);
      expect(await marks.getAttribute("data-series")).toBe(`runs:${first}`);
      expect(await legendKeys(page)).toEqual([first]);
      expect(real.asked.length, "choosing lines needs no analytics read").toBe(analyticsReads);

      // A shorter window really excludes runs of the same entry, and cuts the first bucket at its start edge.
      const partial = await chooseWindow(page, real, PARTIAL, "ready");
      const bucket = partial.buckets[0]!;
      const group = bucket.groups.find((slice) => slice.errors > 0 && slice.runs > slice.errors)!;
      expect(group, "a cut bucket with both failed and other runs in the same entry").toBeDefined();
      expect(group.statuses.interrupted).toBe(0);
      expect(group.statuses.failed).toBe(group.errors);
      const key = group.key;
      const groupTotal = groupRuns(partial).get(key)!;
      expect(groupTotal).toBeLessThan(groupRuns(data).get(key)!);
      const groupAction = breakdownRow(page, key).getByRole("button", { name: `View runs for ${key}`, exact: true });
      const { since, until: end, zone } = partial.window;
      const asked = real.asked.length;
      const groupDialog = await openScopedRuns(page, () => groupAction.click(), { since, end, entry: key, zone, total: groupTotal });
      await shot(page, width, "view-runs-group", PREFIX);
      await backToMonitor(page, groupDialog, groupAction);
      expect(await value(page, "runs")).toBe(count(partial.total.runs));

      // The clipped bucket offers a list for each populated line and a list for all entries.
      await toggle(added, "Enter", true);
      expect(Date.parse(bucket.start)).toBeLessThan(Date.parse(since));
      expect(Date.parse(bucket.end)).toBeLessThan(Date.parse(end));
      const range = dayInterval(bucket);
      const bucketScope = { since, end: bucket.end, entry: key, zone };
      const compared = [first, added].map((entry) => bucket.groups.find((slice) => slice.key === entry)!);
      const compareFigures = chosenByErrors(partial).map((entry) => `${entry}: ${runsWords(bucket.groups.find((slice) => slice.key === entry)!.runs)}`);
      const colours = await legendColours(page);
      const checkGroupActions = async (chart: Locator, kind: "runs" | "errors") => {
        const all = chart.getByTestId(`monitor-bucket-${kind}`);
        expect(await all.isVisible()).toBe(true);
        expect(await all.innerText()).toBe(`View all ${kind} in this bucket`);
        const actions = chart.getByTestId(`monitor-bucket-group-${kind}`);
        expect(await actions.evaluateAll((buttons) => buttons.map((button) => ({
          label: button.textContent, stroke: getComputedStyle(button.querySelector("svg line")!).stroke
        })))).toEqual(compared.map((slice) => ({ label: `View ${kind} for ${slice.key}`, stroke: colours[slice.key] })));
        return actions.and(chart.getByRole("button", { name: `View ${kind} for ${key}`, exact: true }));
      };
      await focusBucket(page, "runs", 0);
      await checkTooltip(page, "runs", range, compareFigures);
      const bucketGroupAction = await checkGroupActions(runsChart, "runs");
      const bucketGroupDialog = await openScopedRuns(page, () => bucketGroupAction.click(), { ...bucketScope, total: group.runs });
      await shot(page, width, "view-runs-bucket-group", PREFIX);
      await backToMonitor(page, bucketGroupDialog, bucketGroupAction);
      await checkTooltip(page, "runs", range, compareFigures);

      await focusBucket(page, "errors", 0);
      const bucketGroupErrors = await checkGroupActions(page.locator(testid("monitor-chart-errors")), "errors");
      const bucketGroupErrorDialog = await openScopedRuns(page, () => bucketGroupErrors.click(), { ...bucketScope, total: group.errors, errorsOnly: true });
      const runRows = bucketGroupErrorDialog.getByTestId("runs-row");
      const runRow = runRows.first();
      const cue = runRow.getByText("Open run record ›", { exact: true });
      await runRow.focus();
      expect(await cue.isVisible()).toBe(true);
      await inViewport(cue, page);
      const trackCount = await runRow.evaluate((row) => new Set([...row.children].map((part) => {
        const { top, height } = part.getBoundingClientRect();
        return Math.round(top + height / 2);
      })).size);
      if (width === 1440) expect(trackCount, "wide Runs rows fit on one line").toBe(1);
      else expect(trackCount, "phone Runs rows stack their details").toBeGreaterThan(1);
      await shot(page, width, "runs-row-cue", PREFIX);

      const runIds = () => runRows.evaluateAll((items) => items.map((item) => item.getAttribute("data-run-id")));
      const beforeRecord = await runIds();
      const scopeText = await bucketGroupErrorDialog.locator("#runs-scope").innerText();
      const [receipts] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url());
          return url.pathname === "/studio/v1/receipts" && url.searchParams.get("runId") === beforeRecord[0];
        }, { timeout: 10_000 }),
        runRow.press("Enter")
      ]);
      expect(receipts.status()).toBe(200);
      const record = page.getByTestId("audit-drawer");
      await record.getByRole("heading", { name: /^Run record/ }).waitFor();
      await record.getByTestId("receipts").waitFor({ state: "attached" });
      expect(await bucketGroupErrorDialog.isVisible()).toBe(false);
      await shot(page, width, "runs-record", PREFIX);
      await record.getByRole("button", { name: "Close the run record", exact: true }).click();
      await record.waitFor({ state: "hidden" });
      await expect.poll(() => runRow.evaluate((row) => document.activeElement === row)).toBe(true);
      expect(await runIds()).toEqual(beforeRecord);
      expect(await bucketGroupErrorDialog.locator("#runs-scope").innerText()).toBe(scopeText);
      expect(await bucketGroupErrorDialog.getByTestId("runs-status").inputValue()).toBe("failed,interrupted");
      await backToMonitor(page, bucketGroupErrorDialog, bucketGroupErrors);
      expect(await words(page, `${testid("monitor-readout-errors")} [data-readout-bucket]`)).toBe(range);

      await breakdownRow(page, key).getByRole("button", { name: `Show only ${key}`, exact: true }).click();
      expect(await value(page, "runs")).toBe(count(groupTotal));
      await focusBucket(page, "runs", 0);
      const figures = [`Runs: ${runsWords(group.runs)}`];
      await checkTooltip(page, "runs", range, figures);
      const runAction = runsChart.getByRole("button", { name: "View runs in this bucket", exact: true });
      await page.keyboard.press("Tab");
      expect(await active(page)).toBe("monitor-bucket-runs");
      const runDialog = await openScopedRuns(page, () => page.keyboard.press("Enter"), { ...bucketScope, total: group.runs });
      await shot(page, width, "view-runs-bucket", PREFIX);
      await backToMonitor(page, runDialog, runAction);
      await checkTooltip(page, "runs", range, figures);

      await focusBucket(page, "errors", 0);
      const errorFigure = `Error rate: ${rate(group.errors, group.finished)} (${count(group.errors)} of ${count(group.finished)} finished ${group.finished === 1 ? "run" : "runs"})`;
      await checkTooltip(page, "errors", range, [errorFigure]);
      const errorAction = page.locator(testid("monitor-chart-errors")).getByRole("button", { name: "View errors in this bucket", exact: true });
      await page.keyboard.press("Tab");
      expect(await active(page)).toBe("monitor-bucket-runs");
      await page.keyboard.press("Tab");
      expect(await active(page)).toBe("monitor-bucket-errors");
      const errorDialog = await openScopedRuns(page, () => page.keyboard.press("Enter"), { ...bucketScope, total: group.errors, errorsOnly: true });
      await shot(page, width, "view-errors-bucket", PREFIX);
      const status = errorDialog.getByTestId("runs-status");
      const allBucketRuns = await openScopedRuns(page, async () => { await status.selectOption(""); }, { ...bucketScope, total: group.runs });
      await backToMonitor(page, allBucketRuns, errorAction);
      await checkTooltip(page, "errors", range, [errorFigure]);
      expect(real.asked.length, "opening and returning from Runs needs no analytics read").toBe(asked);
      clean(watched);
    }, 120_000);

    it("New York midnights, UTC ticks, and a day spanning a clock change", async () => {
      const { watched, page, real, data } = await openSeeded(width, NEW_YORK);
      const expectMidnights = (answer: StudioRunAnalytics) => {
        for (const [index, bucket] of answer.buckets.entries()) {
          expect(localIn(Date.parse(bucket.start), NEW_YORK), "bucket starts at New York midnight").toMatch(/T00:00$/);
          expect(localIn(Date.parse(bucket.end), NEW_YORK), "bucket ends at New York midnight").toMatch(/T00:00$/);
          if (index > 0) expect(bucket.start, "no gap between adjacent buckets").toBe(answer.buckets[index - 1]!.end);
        }
      };
      expect(await words(page, testid("monitor-clock-local"))).toBe(`Your time (${NEW_YORK})`);
      expect(real.asked.at(-1)!.url.searchParams.get("zone")).toBe(NEW_YORK);
      expectMidnights(data);
      expect(await page.locator(testid("monitor-local-days")).count()).toBe(0);
      const ticks = page.locator(`${testid("monitor-chart-runs")} [data-tick="x"]`);
      expect(await ticks.first().innerText()).toBe(dayWords(data.buckets[0]!.start, NEW_YORK));
      expect(await ticks.last().innerText()).toBe(dayWords(data.buckets.at(-1)!.start, NEW_YORK));
      const at = data.buckets.findIndex((bucket) => bucket.total.runs > 0);
      const plot = await focusBucket(page, "runs", at);
      await checkTooltip(page, "runs", dayInterval(data.buckets[at]!, NEW_YORK), [`Runs: ${runsWords(data.buckets[at]!.total.runs)}`]);
      await showBelowHeader(page, page.locator(testid("monitor-chart-runs")));
      await shot(page, width, "local-days", PREFIX);
      await page.keyboard.press("ArrowRight");
      const next = data.buckets[at + 1]!;
      await checkTooltip(page, "runs", dayInterval(next, NEW_YORK), [`Runs: ${runsWords(next.total.runs)}`]);
      await shot(page, width, "bucket-times", PREFIX);
      await plot.blur();

      // UTC leaves the zone out and keeps the same instants for this Custom window. Use the clock group's arrow key.
      let before = real.answers.length;
      await page.locator(testid("monitor-clock-local")).focus();
      await page.keyboard.press("ArrowRight");
      const utc = await answered(real, before);
      await waitState(page, "ready");
      expect(real.asked.at(-1)!.url.searchParams.has("zone"), "UTC does not send a zone").toBe(false);
      expect([utc.window.since, utc.window.until]).toEqual([data.window.since, data.window.until]);
      expect(utc.window.zone).toBeUndefined();
      expect(utc.total.runs).toBe(data.total.runs);
      expect(await value(page, "runs")).toBe(count(utc.total.runs));
      expect(await page.locator(testid("monitor-clock-utc")).getAttribute("aria-checked")).toBe("true");
      expect(await active(page)).toBe("monitor-clock-utc");
      expect(await ticks.first().innerText()).toBe(`${dayWords(utc.buckets[0]!.start)} UTC`);
      expect(await ticks.last().innerText()).toBe(`${dayWords(utc.buckets.at(-1)!.start)} UTC`);
      const localEdge = (iso: string) => `${dayWords(iso, NEW_YORK)}, ${localIn(Date.parse(iso), NEW_YORK).slice(11)}`;
      expect(await words(page, testid("monitor-local-days")))
        .toBe(`Window in your time: ${localEdge(utc.window.since)} – ${localEdge(utc.window.until)}.`);
      expect(await page.locator(testid("monitor-clock-note")).count(), "the run total did not change").toBe(0);
      await focusBucket(page, "runs", 0);
      const utcFirst = utc.buckets[0]!;
      await checkTooltip(page, "runs", dayInterval(utcFirst), [`Runs: ${utcFirst.total.runs === 0 ? "no runs" : runsWords(utcFirst.total.runs)}`]);
      await shot(page, width, "clock-utc", PREFIX);
      await plot.blur();
      before = real.answers.length;
      await page.locator(testid("monitor-clock-local")).click();
      await answered(real, before);
      await waitState(page, "ready");

      // Start two local dates before the transition (Oct 30 for the Nov 1, 2026 fall-back), then end at seeded END.
      const change = newYorkClockChange(END);
      const typed = { since: localIn(change.since, NEW_YORK), until: localIn(END, NEW_YORK) };
      const dst = await chooseWindow(page, real, typed, "ready", (entered) => new Date(entered === typed.since ? change.since : END).toISOString());
      expect(real.asked.at(-1)!.url.searchParams.get("zone")).toBe(NEW_YORK);
      expect(dst.window).toMatchObject({ bucket: "day", zone: NEW_YORK });
      expect(await page.locator(testid("monitor-range-custom")).innerText()).toBe("Custom");
      expectMidnights(dst);
      const transition = dst.buckets.findIndex((bucket) => Date.parse(bucket.start) === change.start);
      expect(transition).toBe(2);
      const day = dst.buckets[transition]!;
      expect(Date.parse(day.end) - Date.parse(day.start), "the server bucket spans the real clock change").toBe(change.hours * HOUR);
      expect(await value(page, "runs")).toBe(count(dst.total.runs));
      await focusBucket(page, "runs", transition);
      const label = dayWords(day.start, NEW_YORK);
      if (day.start.startsWith("2026-11-01")) expect([label, change.hours]).toEqual(["Nov 1", 25]);
      await checkTooltip(page, "runs", dayInterval(day, NEW_YORK, change.hours), [`Runs: ${day.total.runs === 0 ? "no runs" : runsWords(day.total.runs)}`]);
      expect(await page.locator(testid("monitor-local-days")).count(), "the local day needs no UTC explanation").toBe(0);
      expect(await overflowing(page)).toEqual([]);
      const nonemptyDays = dst.buckets.filter((bucket) => bucket.total.runs > 0).length;
      if (nonemptyDays * 2 < dst.buckets.length) {
        expect(await plot.locator("[data-bar]").count(), "sparse Runs uses one bar per nonempty day").toBe(nonemptyDays);
      }
      await shot(page, width, "dst-day", PREFIX);
      await plot.blur();
      clean(watched);
    }, 120_000);
  });

  it("every expected shot was written, at both widths", () => {
    const missing = WIDTHS.flatMap((width) => statesAt(width).map((state) => `${PREFIX}-${width}-${state}.png`))
      .filter((name) => !existsSync(path.join(shotsDir(), name)));
    expect(missing, `missing shots in ${shotsDir()}`).toEqual([]);
  });
});
