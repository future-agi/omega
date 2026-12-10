// This walks the Monitor's keyboard, phone and comparison states in Chromium against the built omega dev, with seeded runs
// in America/Los_Angeles, at 1440x900 light, 1440x900 dark and 390x844 light. It checks that Tab leaves each phone row's
// Metrics summary after one press, that Escape in the cost details closes them before the sheet, that drilled runs give
// their start in the header's clock, that the partial notice is one line, that a held bucket keeps its actions in view
// and looks held, that each chart is named once, and the split legend's actions and order. Shots go to
// .omega/ome42/grade-shots as <step>-<state>-<width>-<scheme>.png. It fails on a non-loopback request, a CSP violation
// or a page error.

import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Locator, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { StudioRunAnalytics, StudioRunListPage } from "@omega/studio-protocol";
import { REPO, killAllDevServers, launchEngine, startDev, watchedContext, workspace,
  type DevServer, type WatchedContext } from "./harness.js";
import { OPEN, SHEET, seedRuns } from "./monitor-support.js";

const ZONE = "America/Los_Angeles";
const LONG_ENTRY = "customer-support-escalation-triage-with-refund-policy-lookup-and-human-handoff-v2";
const HOUR = 3_600_000;
const SHOTS = path.join(REPO, ".omega", "ome42", "grade-shots");
const SIZES = [
  { width: 1440, height: 900, scheme: "light" },
  { width: 1440, height: 900, scheme: "dark" },
  { width: 390, height: 844, scheme: "light" }
] as const;
const titles = ["Runs", "Error rate", "Latency", "Tokens", "Cost", "Feedback"];
const clock = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  hourCycle: "h23", timeZoneName: "shortOffset" });
const dateInputClock = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dateInput = (ms: number) => {
  const { year, month, day, hour, minute } = Object.fromEntries(dateInputClock.formatToParts(new Date(ms)).map(({ type, value }) => [type, value]));
  return `${year}-${month}-${day}T${hour}:${minute}`;
};
const localStart = /^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2} GMT-[78]$/;
const count = (n: number) => n.toLocaleString("en-US");
const summaries = 'summary[aria-label^="Metrics for "]';
const focused = (item: Locator) => item.evaluate((el) => el === document.activeElement);
const sendTab = async (page: Page, target: Locator, key = "Tab") => {
  await page.keyboard.press(key);
  expect(await focused(target), `${key} should reach ${target.toString()}`).toBe(true);
};

async function readAnalytics(page: Page, action: () => Promise<unknown>): Promise<StudioRunAnalytics> {
  const [response] = await Promise.all([
    page.waitForResponse((reply) => new URL(reply.url()).pathname === "/studio/v1/runs/analytics" && reply.request().method() === "GET"),
    action()
  ]);
  expect(response.status()).toBe(200);
  await page.locator(`${SHEET}[data-state="ready"]`).waitFor();
  return await response.json() as StudioRunAnalytics;
}

async function reveal(target: Locator) {
  await target.waitFor({ state: "visible" });
  await target.evaluate((el) => {
    const sheet = el.closest<HTMLElement>('[data-testid="monitor-sheet"]');
    const head = sheet?.querySelector('[data-testid="monitor-head"]');
    if (sheet && head) sheet.scrollTop += el.getBoundingClientRect().top - sheet.getBoundingClientRect().top - head.getBoundingClientRect().height - 12;
    else el.scrollIntoView({ block: "nearest" });
  });
}

async function inViewport(target: Locator, page: Page) {
  const box = await target.boundingBox();
  const { width, height } = page.viewportSize()!;
  expect(box, `${target.toString()} has a box`).not.toBeNull();
  expect(box!.x, `${target.toString()} left`).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width, `${target.toString()} right`).toBeLessThanOrEqual(width);
  expect(box!.y, `${target.toString()} top`).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height, `${target.toString()} bottom`).toBeLessThanOrEqual(height);
}

const tally = (data: StudioRunAnalytics, key: string) => data.buckets.flatMap((bucket) => bucket.groups)
  .filter((group) => group.key === key).reduce((sum, group) => ({ runs: sum.runs + group.runs,
    errors: sum.errors + group.errors, finished: sum.finished + group.finished }), { runs: 0, errors: 0, finished: 0 });

async function checkRate(cell: Locator, { errors, finished }: { errors: number; finished: number }) {
  expect(finished).toBeGreaterThan(0);
  const rate = `${Number(((errors / finished) * 100).toFixed(1))}%`;
  const denominator = cell.locator("span.muted");
  expect(await cell.innerText()).toBe(`${rate}\n(${count(errors)} of ${count(finished)})`);
  expect(await denominator.evaluate((el) => getComputedStyle(el).display)).toBe("block");
}

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  ws = await workspace("monitor-grade-chromium");
  const until = new Date(Math.floor(Date.now() / HOUR) * HOUR).toISOString();
  seedRuns(ws.project, ws.env, { until, days: 5, runs: 60 });
  seedRuns(ws.project, ws.env, { until, days: 2, runs: 14, entries: [LONG_ENTRY] });
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  killAllDevServers();
  await browser?.close();
  if (ws) await rm(ws.dir, { recursive: true, force: true });
});

describe.each(SIZES)("Monitor grading at $width × $height ($scheme)", ({ width, height, scheme }) => {
  const phone = width === 390;
  let watched: WatchedContext | undefined;
  let page: Page;
  let data: StudioRunAnalytics;
  const sheet = () => page.locator(SHEET);
  const byId = (id: string) => sheet().getByTestId(`monitor-${id}`);
  const tableRows = () => byId("table").locator("[data-monitor-breakdown-row]");

  async function shot(state: string, target?: Locator) {
    if (target) await reveal(target);
    await page.screenshot({ path: path.join(SHOTS, `${state}-${width}-${scheme}.png`), caret: "initial" });
  }

  const expandControls = async () => {
    if (phone && await byId("controls-summary").getAttribute("aria-expanded") === "false") await byId("controls-summary").click();
  };
  const splitEntry = async () => {
    await expandControls();
    await byId("by").selectOption({ label: "Entry" });
    await byId("split-legend").waitFor();
  };

  beforeEach(async () => {
    watched = await watchedContext(browser, { viewport: { width, height }, colorScheme: scheme, timezoneId: ZONE });
    page = await watched.context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(dev.link);
    await page.locator('[data-testid="entries-home"][data-state="ready"]').waitFor();
    data = await readAnalytics(page, () => page.locator(OPEN).click());
    expect(data.window).toMatchObject({ bucket: "day", by: "entry", zone: ZONE });
    expect(data.total.runs).toBe(74);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(scheme);
  }, 30_000);

  afterEach(async () => {
    if (!watched) return;
    const { context, elsewhere, violations, errors } = watched;
    watched = undefined;
    await context.close();
    expect({ elsewhere, violations, errors }, "browser guard").toEqual({ elsewhere: [], violations: [], errors: [] });
  });

  it("Tabs through the Entry breakdown, then reverses one stop", async () => {
    await splitEntry();
    const rows = await tableRows().all();
    expect(rows).toHaveLength(4);
    const close = byId("close");
    if (phone) {
      const rowSummary = rows[0]!.locator(summaries);
      await reveal(rowSummary);
      await rows[0]!.getByTestId("monitor-row-plot").focus();
      await sendTab(page, rowSummary);
      await shot("5-kbd-rows");
      for (const [index, row] of rows.entries()) {
        const summary = row.locator(summaries);
        expect(await summary.getAttribute("aria-label")).toBe(`Metrics for ${await row.getByTestId("monitor-row-pick").innerText()}`);
        expect(await focused(summary)).toBe(true);
        expect(await row.getByTestId("monitor-row-errors").isVisible()).toBe(false);
        const next = rows[index + 1];
        if (next) {
          await sendTab(page, next.getByTestId("monitor-row-pick"));
          await sendTab(page, next.getByTestId("monitor-row-runs"));
          await sendTab(page, next.getByTestId("monitor-row-plot"));
          await sendTab(page, next.locator(summaries));
        }
      }
      const total = byId("table").locator('summary[aria-label="Metrics for total"]');
      await sendTab(page, total);
      await shot("5-kbd-total", total);
      await sendTab(page, close);
      await sendTab(page, total, "Shift+Tab");
    } else {
      // The wide table exposes metrics as cells rather than row disclosures.
      expect(await byId("table").locator(summaries).count()).toBe(0);
      expect(await byId("table").getByRole("rowheader", { name: "Total", exact: true }).isVisible()).toBe(true);
      await rows[0]!.getByTestId("monitor-row-pick").focus();
      for (const [index, row] of rows.entries()) {
        const pick = row.getByTestId("monitor-row-pick");
        if (index > 0) await sendTab(page, pick);
        else expect(await focused(pick)).toBe(true);
        const errors = row.getByTestId("monitor-row-errors");
        if (await errors.isVisible()) await sendTab(page, errors);
        await sendTab(page, row.getByTestId("monitor-row-runs"));
        await sendTab(page, row.getByTestId("monitor-row-plot"));
      }
      await sendTab(page, close);
      await sendTab(page, rows.at(-1)!.getByTestId("monitor-row-plot"), "Shift+Tab");
    }
  }, 30_000);

  it("uses Escape to dismiss About cost, return to a plot, and close Monitor", async () => {
    const cost = sheet().getByRole("button", { name: "About cost", exact: true });
    const details = sheet().locator("#monitor-cost-details");
    await cost.click();
    expect(await cost.getAttribute("aria-expanded")).toBe("true");
    expect(await details.isVisible()).toBe(true);
    await shot("5-cost-open", byId("stat-cost"));
    await page.keyboard.press("Escape");
    expect(await sheet().isVisible()).toBe(true);
    expect(await details.isVisible()).toBe(false);
    expect(await cost.getAttribute("aria-expanded")).toBe("false");
    expect(await focused(cost)).toBe(true);
    await shot("5-cost-esc", byId("stat-cost"));
    await page.keyboard.press("Escape");
    expect(await focused(byId("plot-runs"))).toBe(true);
    await page.keyboard.press("Escape");
    await sheet().waitFor({ state: "hidden" });
  }, 30_000);

  it("names the charts, holds a Runs bucket, and lists run starts in the drill clock", async () => {
    const figures = sheet().getByRole("figure");
    expect(await figures.count()).toBe(titles.length);
    for (const title of titles) expect(await sheet().getByRole("figure", { name: title, exact: true }).count()).toBe(1);
    expect(await sheet().getByRole("figure", { name: /Runs runs|Errors errors|Tokens tokens/i }).count()).toBe(0);

    const runs = sheet().getByRole("figure", { name: "Runs", exact: true });
    const plot = byId("plot-runs");
    const populated = data.buckets.map((bucket, index) => ({ bucket, index })).filter(({ bucket }) => bucket.total.runs > 0);
    expect(populated.length).toBeGreaterThan(1);
    const held = populated[1]!;
    const position = (box: { width: number; height: number }, index: number) => ({
      x: box.width * (index + 0.5) / data.buckets.length, y: box.height / 2
    });
    if (phone) await plot.evaluate((el) => el.scrollIntoView({ block: "end" }));
    else {
      await reveal(runs);
      await plot.hover({ position: position((await plot.boundingBox())!, populated[0]!.index) });
      await runs.locator("line[data-crosshair]").waitFor({ state: "attached" });
      expect(await runs.locator("[data-held-band]").count()).toBe(0);
      expect(await runs.getByRole("tooltip").isVisible()).toBe(true);
      await shot("2-hover");
    }
    const before = await sheet().evaluate((el) => el.scrollTop);
    const box = (await plot.boundingBox())!;
    const point = position(box, held.index);
    await page.mouse.click(box.x + point.x, box.y + point.y);
    const band = runs.locator("[data-held-band]");
    const card = runs.locator("[data-held-actions]");
    const view = card.getByRole("button", { name: "View all runs in this bucket", exact: true });
    const clear = card.getByRole("button", { name: "Clear held bucket", exact: true });
    await band.waitFor();
    expect(await runs.locator("line[data-crosshair]").count()).toBe(0);
    expect(await card.getByText(/^Held:/).isVisible()).toBe(true);
    if (phone) await expect.poll(() => sheet().evaluate((el) => el.scrollTop)).toBeGreaterThan(before);
    await inViewport(view, page);
    await inViewport(clear, page);
    await shot("2-held");

    const [response] = await Promise.all([
      page.waitForResponse((reply) => new URL(reply.url()).pathname === "/studio/v1/runs" && reply.request().method() === "GET"),
      view.click()
    ]);
    expect(response.status()).toBe(200);
    const query = new URL(response.url()).searchParams;
    expect(query.get("since")).toBe(held.bucket.start);
    expect(query.get("until")).toBe(held.bucket.end);
    const listed = await response.json() as StudioRunListPage;
    expect(listed.runs).toHaveLength(held.bucket.total.runs);
    const dialog = page.getByRole("dialog", { name: "Runs", exact: true });
    const header = dialog.locator("header").getByText(/^Runs created /);
    expect(await header.innerText()).toBe(`Runs created ${clock.format(new Date(held.bucket.start))} – ${clock.format(new Date(held.bucket.end))} ${ZONE}, newest first.`);
    const rows = dialog.getByTestId("runs-row");
    await expect.poll(() => rows.count()).toBe(listed.runs.length);
    expect(await rows.evaluateAll((items) => items.map((row) => row.getAttribute("data-run-id")))).toEqual(listed.runs.map(({ id }) => id));
    for (const [index, run] of listed.runs.entries()) {
      const time = rows.nth(index).locator("time");
      const shown = await time.innerText();
      expect(await time.locator("..").innerText()).toBe(`Started ${shown}`);
      expect(shown).toMatch(localStart);
      expect(shown).toBe(clock.format(new Date(run.createdAt)));
      expect(shown).not.toBe(run.createdAt);
      expect(await time.getAttribute("datetime")).toBe(run.createdAt);
      expect(await time.getAttribute("title")).toBe(new Date(run.createdAt).toISOString());
    }
    await shot("4-runs-bucket", rows.first());
  }, 30_000);

  it("states the hourly cutoff in one partial notice", async () => {
    await expandControls();
    const hourly = await readAnalytics(page, () => byId("range-24h").click());
    expect(hourly.window).toMatchObject({ bucket: "hour", zone: ZONE });
    const per = sheet().getByRole("radiogroup", { name: "Per", exact: true });
    expect(await per.getByRole("radio", { name: "Hour", exact: true }).getAttribute("aria-checked")).toBe("true");
    const future = Math.floor(Date.now() / HOUR) * HOUR + 3 * HOUR;
    await readAnalytics(page, () => byId("until").fill(dateInput(future)));
    const notice = byId("partial");
    expect(await notice.count()).toBe(1);
    expect(await sheet().locator('[data-testid^="monitor-partial-"]').count()).toBe(0);
    const words = await notice.innerText();
    expect(words).toMatch(/^Data runs to [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}(?: GMT-[78])?; the current hour is partial and later hours have not started\.$/);
    expect(words.match(/\bpartial\b/gi)).toHaveLength(1);
    if (phone) await byId("controls-summary").click();
    await shot("5-partial-hour", notice);
  }, 30_000);

  it("distinguishes choosing, drawing, ordering, and filtering split lines", async () => {
    await splitEntry();
    const legend = byId("split-legend");
    const summary = byId("split-summary");
    const body = legend.locator("#monitor-split-body");
    const groups = legend.locator("[data-split-group]");
    const labels = () => groups.locator("label span[title]").allInnerTexts();
    const chartLegend = byId("chart-runs").locator("[data-legend]");
    const help = legend.getByText("Error ranking: groups with 5+ runs first. Smaller groups fill open spots. Checkboxes draw or hide chart lines. Filter to this applies to the whole Monitor.", { exact: true });
    if (phone) {
      expect(await summary.getAttribute("aria-expanded")).toBe("false");
      expect(await summary.getAttribute("aria-controls")).toBe("monitor-split-body");
      expect(await body.isVisible()).toBe(false);
      expect(await legend.locator("h3").count()).toBe(0);
      await shot("3-legend-collapsed", summary);
      await summary.click();
      expect(await summary.getAttribute("aria-expanded")).toBe("true");
      expect(await body.isVisible()).toBe(true);
      await shot("3-legend-open", summary);
    } else {
      expect(await legend.getByRole("heading", { name: "Lines by entry", exact: true }).isVisible()).toBe(true);
    }
    expect(await labels()).toContain(LONG_ENTRY);
    expect(await help.isVisible()).toBe(true);
    await shot("3-split-entry", phone ? byId("chart-runs") : legend);

    const modelData = await readAnalytics(page, () => byId("by").selectOption({ label: "Model" }));
    expect(modelData.window.by).toBe("model");
    if (phone && await summary.getAttribute("aria-expanded") === "false") await summary.click();
    const modelNote = legend.getByText("A run that used several models counts under each one.", { exact: true });
    expect(await modelNote.isVisible()).toBe(true);
    await shot("3-split-model", legend);

    expect(await byId("plot-runs").locator('circle[data-point="visible"]').count(), "coincident split points are ringed").toBeGreaterThan(0);
    const order = legend.getByRole("group", { name: "Order the legend by" });
    await order.getByRole("button", { name: "Runs", exact: true }).click();
    const before = await labels();
    expect(before.length).toBeGreaterThan(1);
    const byName = order.getByRole("button", { name: "Name", exact: true });
    await byName.click();
    const sorted = [...before].sort((a, b) => a.localeCompare(b, "en"));
    expect(sorted).not.toEqual(before);
    expect(await byName.getAttribute("aria-pressed")).toBe("true");
    expect(await labels()).toEqual(sorted);
    expect(await chartLegend.getByRole("listitem").allInnerTexts()).toEqual(sorted);
    await shot("3-order-name", legend);

    const first = groups.first();
    const label = sorted[0]!;
    const key = (await first.getAttribute("data-split-group"))!;
    const series = byId("plot-runs").locator(`[data-series="runs:${key}"]`);
    expect(await series.count()).toBe(1);
    const draw = first.getByRole("checkbox", { name: `Draw ${label}`, exact: true });
    await draw.uncheck();
    expect(await series.count()).toBe(0);
    expect(await chartLegend.getByRole("listitem").allInnerTexts()).toEqual(sorted.slice(1));
    expect(await byId("focus").count()).toBe(0);
    expect(await byId("stat-runs").locator("dd").first().innerText()).toBe(count(modelData.total.runs));
    await draw.check();
    expect(await series.count()).toBe(1);
    const filter = first.getByRole("button", { name: `Filter to this: ${label} across Monitor`, exact: true });
    expect(await filter.innerText()).toBe("Filter to this");
    await filter.click();
    const filtered = byId("focus");
    expect(await filtered.innerText()).toContain(`Showing only model ${label}: ${count(tally(modelData, key).runs)} of 74 runs.`);
    expect(await legend.count()).toBe(0);
    if (phone) await byId("controls-summary").click();
    await shot("3-filter-to-this", filtered);
  }, 30_000);

  it("shows the finished-run denominators for every entry and Total", async () => {
    await splitEntry();
    const table = byId("table");
    const rows = await tableRows().all();
    expect(rows).toHaveLength(4);
    let example: Locator | undefined;
    for (const row of rows) {
      const key = (await row.getByTestId("monitor-row-pick").getAttribute("data-key"))!;
      const metric = tally(data, key);
      if (phone) {
        const summary = row.locator(summaries);
        const errorDrill = row.getByTestId("monitor-row-errors");
        expect(await errorDrill.isVisible()).toBe(false);
        await summary.click();
        await checkRate(row.getByText("Error rate", { exact: true }).locator("+ dd"), metric);
        if (metric.errors > 0) {
          await errorDrill.waitFor();
          expect(await errorDrill.innerText()).toBe(`View ${metric.errors} ${metric.errors === 1 ? "error" : "errors"}`);
          expect(await errorDrill.evaluate((button) => button.closest("details"))).toBeNull();
          example = row;
        }
        await summary.click();
      } else await checkRate(row.getByRole("cell").nth(2), metric);
    }
    if (phone) {
      expect(example).toBeDefined();
      const total = table.locator('summary[aria-label="Metrics for total"]');
      await total.click();
      await checkRate(total.locator("..").getByText("Error rate", { exact: true }).locator("+ dd"), data.total);
      await example!.locator(summaries).click();
      await shot("3-table", example);
      await example!.locator(summaries).click();
      await byId("table-phone-sort").selectOption("errorRate");
      for (const row of rows) {
        const key = (await row.getByTestId("monitor-row-pick").getAttribute("data-key"))!;
        const { errors, finished } = tally(data, key);
        const rate = `${Number(((errors / finished) * 100).toFixed(1))}%`;
        expect(await row.locator("details").getAttribute("open")).toBeNull();
        expect(await row.getByText(`Error rate ${rate} · ${count(errors)} of ${count(finished)}`, { exact: false }).isVisible()).toBe(true);
      }
      await shot("3-table-rate-sort", example);
    } else {
      await checkRate(table.locator("tfoot").getByRole("cell").nth(2), data.total);
      await shot("3-table", table);
    }
  }, 30_000);
});
