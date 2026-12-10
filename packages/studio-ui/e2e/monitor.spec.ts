// The Monitor sheet (run analytics over a window: six charts, a breakdown table, notices) in a real browser against the
// BUILT `omega dev` on a copy of the Studio fixture. omega dev lists the run analytics capability in GET info and serves
// GET /studio/v1/runs/analytics; this spec answers every analytics request itself, with the protocol fixture (2 runs
// over 2 day buckets by entry, one unpriced call, 2 feedback keys) or a variant cut from it, so each figure, notice and
// query is fixed. monitor-seeded.spec.ts reads the real route over seeded runs. At 1440×900 and at 390×844:
//  1. Without the capability the header has no Monitor button at all: for that case only, the page's GET info is the
//     real answer with "run-analytics" taken out (the real answer lists it, which the case checks first).
//  2. Monitor in the header opens the sheet; while the first answer is held 1.5 s it says it is reading, then shows the
//     fixture: six charts (feedback a plot per key), a row per group and a Total row, labelled latency percentiles,
//     the Cost tile's disclosure and exact figure in the table, the cost chart's bucket tooltip, the yes/no note
//     under the feedback chart, and a status line that says what is shown.
//     Two chart columns at 1440, one at 390, where the sheet fills the screen, the breakdown uses expandable metrics,
//     the page and breakdown fit without sideways scroll, and every button, select and field is at least 44 px tall. axe finds nothing
//     serious or critical in the sheet. The title row with Close stays at the top, opaque, as the sheet scrolls at both widths.
//     Escape closes About cost, then returns focus to the last plot, then closes the sheet and returns focus to Monitor.
//  3. Keys: Alt+Shift+M reaches Monitor from Home, Enter opens the sheet, Tab stays inside it, and Escape clears the held
//     bucket before closing the sheet and returning focus.
//  4. The first request asks for the last 7 days by day by entry on the browser clock; each range, bucket (5 min, Hour, Day), group or
//     custom window asks again with exactly that query (a custom window is marked Custom), and a window that ends
//     before it starts asks nothing.
//  5. No runs: the sheet says so and the range buttons still ask again; Close closes it.
//  6. Groups cut in a bucket (a notice pointing to the note under the table), runs past the read cap and unreadable
//     runs each have their notice.
//  7. A refused read says so with Retry; Retry reads again and shows the answer.
// Every state is screenshotted as monitor-<width>-<state>.png. Every non-loopback request is aborted and recorded
// (there must be none), and so is every CSP violation and page error.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import {
  axeSheet, CHART_IDS, ERROR_WORDS, FEEDBACK_NOTE, fixture, GROUPS_CUT_NOTE, GROUPS_CUT_WORDS, LOADING_WORDS, OPEN, routeMonitor, SHEET,
  shortTargets, shot, shotPages, TRUNCATED_WORDS, UNREADABLE_WORDS, VARIANTS,
  type MonitorRoutes
} from "./monitor-support.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WIDTHS = [1440, 390] as const;
const CONTROLS = ['[data-testid^="monitor-range-"]', '[data-testid="monitor-since"]', '[data-testid="monitor-until"]',
  '[data-testid^="monitor-bucket-"]', '[data-testid="monitor-by"]'].map((item) => `${SHEET} ${item}`).join(", ");
const testid = (id: string) => `${SHEET} [data-testid="${id}"]`;

describe.each(e2eEngines())("Monitor sheet in %s (built omega dev; run analytics answered by the spec from the fixture)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const contexts: WatchedContext[] = [];

  beforeAll(async () => {
    ws = await workspace(`monitor-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    for (const watched of contexts) await watched.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  /** A page at `width` (UTC, so dates read the same anywhere) with Monitor's routes, on Home once it is ready. */
  async function open(width: number, setup?: (routes: MonitorRoutes) => void, capability = true): Promise<{ watched: WatchedContext; page: Page; routes: MonitorRoutes }> {
    const watched = await watchedContext(browser, { viewport: { width, height: width === 390 ? 844 : 900 }, timezoneId: "UTC" });
    contexts.push(watched);
    const page = await watched.context.newPage();
    const routes = await routeMonitor(page, capability);
    setup?.(routes);
    await page.goto(dev.link);
    await page.waitForSelector(HOME_READY, { timeout: 30_000 });
    if (capability) {
      expect(routes.infoPatched(), "GET info is the server's own answer").toBe(0);
      // Home is ready, so the header has read info: Monitor shows here or not at all.
      await page.locator(OPEN).waitFor({ timeout: 10_000 });
    } else {
      expect(routes.infoPatched(), "GET info answered with run-analytics taken out").toBeGreaterThan(0);
    }
    return { watched, page, routes };
  }
  const clean = (watched: WatchedContext) => {
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  };
  const stateOf = (page: Page) => page.locator(SHEET).getAttribute("data-state");
  const waitState = (page: Page, state: string, timeout = 10_000) => page.waitForSelector(`${SHEET}[data-state="${state}"]`, { timeout });
  const words = async (page: Page, selector: string) => (await page.locator(selector).innerText()).replace(/\s+/g, " ").trim();
  /** Waits for the page to ask for analytics again after `before` requests, and returns that request's query. */
  async function nextQuery(routes: MonitorRoutes, before: number): Promise<URLSearchParams> {
    await expect.poll(() => routes.asked.length, { timeout: 5_000 }).toBeGreaterThan(before);
    return routes.asked[routes.asked.length - 1]!.url.searchParams;
  }
  const span = (query: URLSearchParams) => Date.parse(query.get("until")!) - Date.parse(query.get("since")!);
  async function closesWithFocusBack(page: Page, how: () => Promise<void>) {
    await how();
    await page.waitForSelector(SHEET, { state: "detached", timeout: 5_000 });
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid), "focus returns to Monitor").toBe("monitor-open");
  }

  it("without the run analytics capability the header has no Monitor button", async () => {
    const info = await dev.api<{ capabilities: string[] }>("/studio/v1/info");
    expect(info.capabilities, "omega dev lists run analytics").toContain("run-analytics");
    const { watched, page, routes } = await open(1440, undefined, false);
    await page.waitForSelector('[data-testid="header"]');
    expect(await page.locator(OPEN).count()).toBe(0);
    expect(await page.locator('[data-testid="header"]').innerText()).not.toContain("Monitor");
    expect(routes.asked).toEqual([]);
    clean(watched);
  }, 60_000);

  describe.each(WIDTHS)("at %i px", (width) => {
    it("Monitor in the header opens the sheet: reading, then the fixture's charts, rows, notices and exact cost; Escape closes", async () => {
      const { watched, page, routes } = await open(width, (r) => r.answer({ kind: "data", data: fixture(), delayMs: 1_500 }, { kind: "data", data: fixture() }));
      const button = page.locator(OPEN);
      await button.waitFor();
      expect((await button.innerText()).trim()).toBe("Monitor");
      if (width === 390) {
        expect(await button.locator('svg[aria-hidden="true"]').isVisible()).toBe(true);
        expect(await page.getByTestId("header").evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      }
      await button.click();

      // Reading: the sheet is a modal dialog named by its title, saying it reads.
      await waitState(page, "loading", 5_000);
      const sheet = page.locator(SHEET);
      expect(await sheet.getAttribute("role")).toBe("dialog");
      expect(await sheet.getAttribute("aria-modal")).toBe("true");
      expect(await sheet.getAttribute("aria-labelledby")).toBe("monitor-title");
      expect((await page.locator("#monitor-title").innerText()).trim()).toBe("Monitor");
      expect(await page.locator(`${SHEET} [role="status"]`).count(), "one status line").toBe(1);
      expect(await words(page, `${SHEET} [role="status"]`)).toContain(LOADING_WORDS);
      expect(await page.locator(testid("monitor-loading")).isVisible(), "the reading words are shown").toBe(true);
      await shot(page, width, "loading");

      // Ready with the fixture.
      await waitState(page, "ready");
      expect(routes.asked.length).toBeGreaterThanOrEqual(1);
      expect(routes.asked.every((item) => item.authorization?.startsWith("Bearer ")), "every analytics request carries the token").toBe(true);
      for (const id of CHART_IDS) {
        const chart = page.locator(testid(`monitor-chart-${id}`));
        expect(await chart.count(), `chart ${id}`).toBe(1);
        // Feedback draws one plot per key (the fixture has 2), each on its own axis; every other chart has one plot.
        expect(await chart.locator('svg[role="img"]').count(), `chart ${id} svg`).toBe(id === "feedback" ? fixture().total.feedback.length : 1);
      }
      const table = page.locator(testid("monitor-table"));
      const metrics = ["Runs", "Errors", "Error rate", "Max latency", "Tokens in", "Tokens out", "Cost", "Feedback"];
      expect(await table.getByTestId("monitor-row-pick").allInnerTexts()).toEqual(["review", "triage"]);
      expect(await table.getByText("Total", { exact: true }).isVisible()).toBe(true);
      if (width === 390) {
        const summary = table.locator('summary[aria-label="Metrics for total"]');
        const details = summary.locator("..");
        expect(await details.locator("dl").isVisible()).toBe(false);
        await summary.click();
        expect(await details.locator("dt").allInnerTexts()).toEqual(metrics);
        expect(await details.locator('[title="$0.0006"]').isVisible(), "exact cost in the phone metrics").toBe(true);
        await summary.click();
      } else {
        const heads = (await table.locator("thead th").allInnerTexts()).map((item) => item.trim());
        expect(heads).toEqual(["Entry", ...metrics, "Run list", "Plot"]);
      }
      const costInfo = page.locator(testid("monitor-cost-info"));
      expect(await costInfo.getAttribute("aria-expanded")).toBe("false");
      expect(await page.locator(testid("monitor-unpriced")).isVisible()).toBe(false);
      await costInfo.click();
      const unpriced = await words(page, testid("monitor-unpriced"));
      expect(unpriced).toContain("Cost shows priced calls only");
      expect(unpriced).toContain("1 call");
      expect(unpriced).toContain("local-example");
      expect(await words(page, `${SHEET} #monitor-cost-details`)).toContain("Cost is an estimate in US dollars. Exact sum of priced calls: $0.0006.");
      expect(await words(page, testid("monitor-stat-cost-detail"))).toBe("1 unpriced call");
      expect(await words(page, testid("monitor-stat-latency"))).toBe("Latency p50 420.0 ms p95 1.2 s p99 1.2 s");
      // The status line says, for screen readers only, what is shown; the reading words are gone.
      const status = page.locator(`${SHEET} [role="status"]`);
      expect((await status.textContent() ?? "").trim()).toMatch(/^Showing 2 runs created May 1 – May 3 UTC, per day, no split\.$/);
      expect(await words(page, testid("monitor-stat-error-rate-detail")), "the error rate's errors and finished runs").toBe(
        `${String(fixture().total.errors)} of ${String(fixture().total.finished)} ${fixture().total.finished === 1 ? "finished run" : "finished runs"}`);
      // The phone has a sort menu; on wide layouts the table headers sort it.
      if (width === 390) {
        const sort = page.locator(testid("monitor-table-phone-sort"));
        expect(await sort.inputValue()).toBe("runs");
        expect(await sort.locator("option").allTextContents()).toEqual(["Entry", ...metrics]);
      } else {
        for (const column of ["name", "runs", "errors", "errorRate", "maxMs", "tokensIn", "tokensOut", "cost"]) {
          expect(await table.locator(`thead th [data-testid="monitor-table-sort-${column}"]`).count(), `${column} header sorts`).toBe(1);
        }
        expect(await table.locator("thead th[aria-sort]").count()).toBe(0);
      }
      expect(await page.locator(testid("monitor-range-custom")).count(), "the 7 days preset is not Custom").toBe(0);
      expect(await status.evaluate((element) => element.getBoundingClientRect().height), "status line visually hidden").toBeLessThanOrEqual(1);
      expect(await page.locator(testid("monitor-loading")).count()).toBe(0);
      expect(await words(page, SHEET)).toMatch(/May 1\b[\s\S]*May 3\b/);
      // The table holds exact cost and the floating tooltip reads the cost of the selected bucket.
      expect(await page.locator(`${testid("monitor-table")} [title="$0.0006"]`).count(), "exact cost in the table").toBeGreaterThanOrEqual(1);
      const costPlot = page.locator(testid("monitor-plot-cost"));
      await costPlot.focus();
      await page.keyboard.press("Home");
      const costTooltip = costPlot.getByRole("tooltip");
      expect(await costTooltip.locator("[data-readout-bucket]").innerText()).toBe("May 1, 00:00 – May 2, 00:00 (UTC)");
      expect(await costTooltip.locator("li").allInnerTexts()).toEqual(["Priced cost: $0.0006"]);
      await costPlot.blur();
      expect(await words(page, testid("monitor-chart-feedback")), "the yes/no note under the feedback chart").toContain(FEEDBACK_NOTE);
      for (const id of ["monitor-empty", "monitor-error", "monitor-groups-cut", "monitor-truncated", "monitor-unreadable"]) {
        expect(await page.locator(testid(id)).count(), `${id} absent`).toBe(0);
      }

      // Layout: two chart columns at 1440, one at 390 where the sheet is the whole screen.
      const lefts = await page.locator(`${SHEET} [data-testid^="monitor-chart-"]`).evaluateAll((items) => [...new Set(items.map((item) => Math.round(item.getBoundingClientRect().left)))]);
      expect(lefts.length, `chart columns at ${width}`).toBe(width === 390 ? 1 : 2);
      if (width === 390) {
        const box = (await sheet.boundingBox())!;
        expect(box.x, "sheet starts at the left edge").toBeLessThanOrEqual(1);
        expect(box.width, "sheet fills the width").toBeGreaterThanOrEqual(389);
        expect(await page.evaluate(() => document.documentElement.scrollWidth), "no page sideways scroll at 390").toBeLessThanOrEqual(390);
        const tableBox = (await table.boundingBox())!;
        expect(tableBox.x + tableBox.width, "breakdown inside the screen").toBeLessThanOrEqual(390.5);
        expect(await table.evaluate((element) => element.scrollWidth <= element.clientWidth), "breakdown fits without sideways scroll").toBe(true);
        expect(await shortTargets(page, 44), "targets under 44 px at 390").toEqual([]);
      } else {
        expect(await shortTargets(page, 32, CONTROLS), "controls under 32 px at 1440").toEqual([]);
      }
      // The title, range and Close stay at the top of the sheet, opaque over the scrolling report.
      const before = (await sheet.boundingBox())!;
      await sheet.evaluate((element) => { element.scrollTop = 900; });
      expect(await sheet.evaluate((element) => element.scrollTop), "the report scrolled").toBeGreaterThan(0);
      const head = await page.locator(testid("monitor-head")).evaluate((element) => {
        const box = element.getBoundingClientRect();
        const close = element.querySelector('[data-testid="monitor-close"]')!.getBoundingClientRect();
        const hit = document.elementFromPoint(close.left + close.width / 2, close.top + close.height / 2);
        return { top: box.top, height: box.height, background: getComputedStyle(element).backgroundColor, closeHit: Boolean(hit?.closest('[data-testid="monitor-close"]')) };
      });
      expect(Math.abs(head.top - before.y), "header at the top of the sheet").toBeLessThanOrEqual(0.5);
      expect(head.height, "header no taller than a strip").toBeLessThanOrEqual(140);
      expect(head.background, "header opaque").toMatch(/^rgb\(/);
      expect(head.closeHit, "Close reachable while scrolled").toBe(true);
      expect(await words(page, testid("monitor-subtitle"))).toBe("May 1 – May 3 · UTC");
      await shot(page, width, "ready-scrolled");
      await sheet.evaluate((element) => { element.scrollTop = 0; });
      expect(await axeSheet(page), "axe serious/critical in the sheet").toEqual([]);
      await shot(page, width, "ready");
      expect(await shotPages(page, width, "ready"), "the whole sheet screenshotted").toBeGreaterThanOrEqual(2);

      const runsPlot = page.locator(testid("monitor-plot-runs"));
      const focused = (element: Element) => document.activeElement === element;
      await runsPlot.focus();
      await page.keyboard.press("Escape");
      expect(await costInfo.getAttribute("aria-expanded"), "Escape closes About cost first").toBe("false");
      expect(await costInfo.evaluate(focused)).toBe(true);
      await page.keyboard.press("Escape");
      expect(await runsPlot.evaluate(focused), "Escape then returns to the last plot").toBe(true);
      await closesWithFocusBack(page, () => page.keyboard.press("Escape"));
      clean(watched);
    }, 90_000);

    it("keys: reach Monitor from Home, hold a bucket, and return focus with Escape", async () => {
      const { watched, page } = await open(width);
      const opener = page.locator(OPEN);
      const ask = page.getByTestId("ask-box").first();
      const focused = (element: Element) => document.activeElement === element;
      if (width >= 600) await expect.poll(() => ask.evaluate(focused)).toBe(true);
      else await ask.focus();
      await page.keyboard.press("Alt+Shift+M");
      expect(await opener.evaluate(focused)).toBe(true);
      await page.keyboard.press("Enter");
      await waitState(page, "ready");
      expect(await page.evaluate((selector) => document.querySelector(selector)?.contains(document.activeElement) ?? false, SHEET), "focus moves into the sheet").toBe(true);
      for (let presses = 0; presses < 30; presses++) {
        await page.keyboard.press(presses < 24 ? "Tab" : "Shift+Tab");
        expect(await page.evaluate((selector) => document.querySelector(selector)?.contains(document.activeElement) ?? false, SHEET), `focus inside after ${presses + 1} presses`).toBe(true);
      }
      const plot = page.locator(testid("monitor-plot-runs"));
      await plot.focus();
      await page.keyboard.press("Home");
      await page.keyboard.press("Space");
      const band = plot.locator("[data-held-band]");
      await band.waitFor();
      await page.keyboard.press("Escape");
      await band.waitFor({ state: "detached" });
      expect(await page.locator(SHEET).isVisible()).toBe(true);
      await closesWithFocusBack(page, () => page.keyboard.press("Escape"));
      await page.keyboard.press("Enter");
      await waitState(page, "ready");
      await page.keyboard.press("Escape");
      expect(await plot.evaluate(focused)).toBe(true);
      await closesWithFocusBack(page, () => page.keyboard.press("Escape"));
      clean(watched);
    }, 60_000);

    it("the first read is the last 7 days by day by entry; range, bucket, group and a custom window each ask with exactly that", async () => {
      const { watched, page, routes } = await open(width);
      const opened = Date.now();
      await page.locator(OPEN).click();
      await waitState(page, "ready");
      const first = routes.asked[0]!.url.searchParams;
      expect([first.get("bucket"), first.get("by"), first.get("zone")]).toEqual(["day", "entry", "UTC"]);
      expect(span(first)).toBe(7 * DAY);
      const until = Date.parse(first.get("until")!);
      expect(until % DAY, "the window ends at UTC midnight").toBe(0);
      expect(until).toBeGreaterThanOrEqual(opened - 60_000);
      expect(until).toBeLessThanOrEqual(Date.now() + DAY);
      const summary = page.locator(testid("monitor-controls-summary"));
      if (width === 390) await summary.click();
      expect(await page.locator(testid("monitor-range-7d")).getAttribute("aria-checked")).toBe("true");

      let before = routes.asked.length;
      await page.locator(testid("monitor-range-24h")).click();
      let query = await nextQuery(routes, before);
      expect([span(query), query.get("bucket"), query.get("by")]).toEqual([DAY, "hour", "entry"]);
      expect(Date.parse(query.get("until")!) % HOUR).toBe(0);
      expect(await page.locator(testid("monitor-range-24h")).getAttribute("aria-checked")).toBe("true");
      await waitState(page, "ready");

      before = routes.asked.length;
      await page.locator(testid("monitor-range-30d")).click();
      query = await nextQuery(routes, before);
      expect([span(query), query.get("bucket"), query.get("by")]).toEqual([30 * DAY, "day", "entry"]);
      expect(await page.locator(testid("monitor-bucket-day")).getAttribute("aria-checked")).toBe("true");
      await waitState(page, "ready");
      const window30 = [query.get("since"), query.get("until")];

      before = routes.asked.length;
      await page.locator(testid("monitor-bucket-hour")).click();
      query = await nextQuery(routes, before);
      expect([query.get("since"), query.get("until"), query.get("bucket"), query.get("by")]).toEqual([...window30, "hour", "entry"]);
      expect(await page.locator(testid("monitor-bucket-hour")).getAttribute("aria-checked")).toBe("true");
      await waitState(page, "ready");

      before = routes.asked.length;
      await page.locator(testid("monitor-bucket-day")).click();
      query = await nextQuery(routes, before);
      expect(query.get("bucket")).toBe("day");
      await waitState(page, "ready");

      for (const [label, by] of [["Model", "model"], ["Status", "status"], ["Entry", "entry"]] as const) {
        before = routes.asked.length;
        await page.locator(testid("monitor-by")).selectOption({ label });
        query = await nextQuery(routes, before);
        expect([query.get("by"), query.get("bucket")], `group by ${label}`).toEqual([by, "day"]);
        await waitState(page, "ready");
      }
      await shot(page, width, "controls");

      // A custom window in local time (UTC here) asks for exactly those instants.
      await page.locator(testid("monitor-since")).fill("2026-05-01T00:00");
      await page.locator(testid("monitor-until")).fill("2026-05-03T00:00");
      await expect.poll(() => {
        const last = routes.asked[routes.asked.length - 1]!.url.searchParams;
        return [Date.parse(last.get("since") ?? ""), Date.parse(last.get("until") ?? "")];
      }, { timeout: 5_000 }).toEqual([Date.parse("2026-05-01T00:00:00Z"), Date.parse("2026-05-03T00:00:00Z")]);
      await waitState(page, "ready");
      expect(await words(page, testid("monitor-range-custom")), "a window no preset matches is marked Custom").toBe("Custom");
      for (const range of ["24h", "7d", "30d"]) expect(await page.locator(testid(`monitor-range-${range}`)).getAttribute("aria-checked")).toBe("false");
      // 5 min over the custom window asks for exactly that window per 5 minutes.
      before = routes.asked.length;
      await page.locator(testid("monitor-bucket-5m")).click();
      query = await nextQuery(routes, before);
      expect([query.get("since"), query.get("until"), query.get("bucket"), query.get("by")])
        .toEqual([new Date("2026-05-01T00:00:00Z").toISOString(), new Date("2026-05-03T00:00:00Z").toISOString(), "5m", "entry"]);
      expect(await page.locator(testid("monitor-bucket-5m")).getAttribute("aria-checked")).toBe("true");
      expect(await words(page, testid("monitor-bucket-5m"))).toBe("5 min");
      await waitState(page, "ready");
      // A window that ends before it starts asks nothing.
      before = routes.asked.length;
      await page.locator(testid("monitor-since")).fill("2026-05-04T00:00");
      expect(await words(page, testid("monitor-controls-message"))).toBe("The start must be before the end.");
      await page.waitForTimeout(800);
      expect(routes.asked.length, "no request for a start after the end").toBe(before);
      expect(routes.asked.every((item) => item.authorization?.startsWith("Bearer "))).toBe(true);
      if (width === 390) expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      clean(watched);
    }, 90_000);

    it("no runs in the range: the sheet says so, the range buttons still ask again, Close closes it", async () => {
      const { watched, page, routes } = await open(width, (r) => r.answer({ kind: "data", data: VARIANTS.empty() }));
      await page.locator(OPEN).click();
      await waitState(page, "empty");
      const said = await words(page, testid("monitor-empty"));
      expect(said).toContain("No runs in this range.");
      expect(said).toContain("Choose a longer range, or run an agent and come back.");
      if (width === 390) {
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        expect(await shortTargets(page, 44), "targets under 44 px at 390").toEqual([]);
      }
      expect(await axeSheet(page), "axe serious/critical in the empty sheet").toEqual([]);
      await shot(page, width, "empty");
      routes.answer({ kind: "data", data: fixture() });
      const before = routes.asked.length;
      await page.locator(testid("monitor-empty-30d")).click();
      expect(span(await nextQuery(routes, before))).toBe(30 * DAY);
      await waitState(page, "ready");
      await closesWithFocusBack(page, () => page.locator(testid("monitor-close")).click());
      clean(watched);
    }, 60_000);

    it("groups cut in a bucket: the rows say they leave some groups out", async () => {
      const { watched, page } = await open(width, (r) => r.answer({ kind: "data", data: VARIANTS.groupsCut() }));
      await page.locator(OPEN).click();
      await waitState(page, "ready");
      await page.locator(testid("monitor-groups-cut")).waitFor();
      expect(await words(page, testid("monitor-groups-cut"))).toBe(GROUPS_CUT_WORDS);
      // The note it points to sits under the table.
      const note = page.locator(testid("monitor-table-groups-cut"));
      expect(await words(page, testid("monitor-table-groups-cut"))).toBe(GROUPS_CUT_NOTE("1"));
      const tableBottom = await page.locator(testid("monitor-table")).evaluate((element) => element.getBoundingClientRect().bottom);
      expect(await note.evaluate((element) => element.getBoundingClientRect().top), "note under the table").toBeGreaterThanOrEqual(tableBottom);
      expect(await page.locator(testid("monitor-truncated")).count()).toBe(0);
      if (width === 390) expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.locator(testid("monitor-groups-cut")).scrollIntoViewIfNeeded();
      await shot(page, width, "groups-cut");
      await page.getByRole("button", { name: "Go to breakdown", exact: true }).click();
      expect(await note.evaluate((element) => element === document.activeElement)).toBe(true);
      const noteBox = (await note.boundingBox())!;
      const headBox = (await page.getByTestId("monitor-head").boundingBox())!;
      expect(noteBox.y).toBeGreaterThanOrEqual(headBox.y + headBox.height);
      expect(noteBox.y + noteBox.height).toBeLessThanOrEqual(page.viewportSize()!.height);
      await shot(page, width, "groups-cut-note");
      clean(watched);
    }, 60_000);

    it("runs past the read cap and unreadable runs: each has its notice", async () => {
      const { watched, page } = await open(width, (r) => r.answer({ kind: "data", data: VARIANTS.truncated() }));
      await page.locator(OPEN).click();
      await waitState(page, "ready");
      expect(await words(page, testid("monitor-truncated"))).toContain(TRUNCATED_WORDS);
      expect(await words(page, testid("monitor-unreadable"))).toBe(UNREADABLE_WORDS(3));
      expect(await page.locator(testid("monitor-groups-cut")).count()).toBe(0);
      if (width === 390) expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(page, width, "truncated");
      clean(watched);
    }, 60_000);

    it("a refused read says so with Retry; Retry reads again and shows the answer", async () => {
      const { watched, page, routes } = await open(width, (r) => r.answer(
        { kind: "refuse", status: 500, code: "invalid_request", message: "The analytics read failed." }, { kind: "data", data: fixture() }));
      await page.locator(OPEN).click();
      await waitState(page, "error");
      const error = page.locator(testid("monitor-error"));
      expect(await error.getAttribute("role")).toBe("alert");
      expect(await words(page, testid("monitor-error"))).toContain(ERROR_WORDS);
      const retry = page.locator(testid("monitor-retry"));
      expect((await retry.innerText()).trim()).toBe("Retry");
      if (width === 390) expect(await shortTargets(page, 44), "targets under 44 px at 390").toEqual([]);
      expect(await axeSheet(page), "axe serious/critical in the error sheet").toEqual([]);
      await shot(page, width, "error");
      const before = routes.asked.length;
      await retry.click();
      await nextQuery(routes, before);
      await waitState(page, "ready");
      expect(await page.locator(testid("monitor-error")).count()).toBe(0);
      expect(await stateOf(page)).toBe("ready");
      clean(watched);
    }, 60_000);
  });
});
