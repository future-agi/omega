// This walks the Monitor fixes in Chromium against the built omega dev, with seeded runs and a New York browser clock,
// at 1440x900 light, 1440x900 dark and 390x844 light. It checks the phone's sorted figures, fair error leaders and chart
// colours, missing chosen groups and their return, clock totals, and the keyboard path from Home through close/reopen.
// Shots go to .omega/ome42/r9-shots as <step>-<state>-<width>-<scheme>.png. It fails on a non-loopback request,
// a CSP violation or a page error.

import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Locator, Page } from "playwright";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REPO, killAllDevServers, launchEngine, startDev, watchedContext, workspace,
  type DevServer, type WatchedContext } from "./harness.js";
import { OPEN, SHEET, seedRuns } from "./monitor-support.js";

const ZONE = "America/New_York";
const HOUR = 3_600_000, DAY = 24 * HOUR;
// Keep the fixed browser clock behind the server's real clock. All seed times are relative to this UTC midnight.
const TODAY = Math.floor(Date.now() / DAY) * DAY - DAY;
const NOW = TODAY + 12 * HOUR;
const FROM = TODAY - 3 * DAY + 5.25 * HOUR;
const TO = TODAY - 2 * DAY - 10 * 60_000;
const SHOTS = path.join(REPO, ".omega", "ome42", "r9-shots");
const SIZES = [
  { width: 1440, height: 900, scheme: "light" },
  { width: 1440, height: 900, scheme: "dark" },
  { width: 390, height: 844, scheme: "light" }
] as const;
const ARCHIVE = "billing-archive";
const EDGES = ["edge-a", "edge-b", "edge-c", "edge-d"];
const ISO = (ms: number) => new Date(ms).toISOString();
const localInput = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function dateField(ms: number, utc: boolean) {
  if (utc) return ISO(ms).slice(0, 16);
  const { year, month, day, hour, minute } = Object.fromEntries(localInput.formatToParts(ms).map(({ type, value }) => [type, value]));
  return `${year}-${month}-${day}T${hour}:${minute}`;
}
const localDay = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, month: "short", day: "numeric" });
const localTime = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const wall = (iso: string) => `${localDay.format(Date.parse(iso))}, ${localTime.format(Date.parse(iso))}`;

type GroupTally = { runs: number; errors: number; finished: number; maxMs: number };
function tallies(data: StudioRunAnalytics) {
  const result = new Map<string, GroupTally>();
  for (const group of data.buckets.flatMap((bucket) => bucket.groups)) {
    const current = result.get(group.key) ?? { runs: 0, errors: 0, finished: 0, maxMs: 0 };
    result.set(group.key, { runs: current.runs + group.runs, errors: current.errors + group.errors,
      finished: current.finished + group.finished, maxMs: Math.max(current.maxMs, group.latency.maxMs ?? 0) });
  }
  return result;
}

async function readAnalytics(page: Page, action: () => Promise<unknown>): Promise<StudioRunAnalytics> {
  const [response] = await Promise.all([
    page.waitForResponse((reply) => new URL(reply.url()).pathname === "/studio/v1/runs/analytics" && reply.request().method() === "GET"),
    action()
  ]);
  expect(response.status()).toBe(200);
  await page.locator(`${SHEET}[data-state="ready"]`).waitFor();
  return await response.json() as StudioRunAnalytics;
}

const focused = (target: Locator) => target.evaluate((el) => el === document.activeElement);
const stroke = (target: Locator) => target.evaluate((el) => getComputedStyle(el).stroke);

async function checkRing(target: Locator) {
  const ring = await target.evaluate((el) => {
    const style = getComputedStyle(el);
    const bounds = el.getBoundingClientRect();
    // Hit-test inside each edge so an outline behind the sticky header or clipped by the sheet doesn't count.
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    const visibleEdge = [[x, bounds.top + 1], [x, bounds.bottom - 1], [bounds.left + 1, y], [bounds.right - 1, y]]
      .some(([px, py]) => el.contains(document.elementFromPoint(px!, py!)));
    return { focusVisible: el.matches(":focus-visible"), style: style.outlineStyle, width: parseFloat(style.outlineWidth),
      color: style.outlineColor, visibleEdge };
  });
  expect(ring, `keyboard focus ring on ${await target.getAttribute("data-testid") ?? await target.getAttribute("aria-label") ?? await target.innerText()}`)
    .toMatchObject({ focusVisible: true, style: "solid", width: 2, visibleEdge: true });
  expect(ring.color).not.toBe("rgba(0, 0, 0, 0)");
}

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  ws = await workspace("monitor-fixes-chromium");
  const seed = (until: number, days: number, runs: number, entries: readonly string[]) =>
    seedRuns(ws.project, ws.env, { until: ISO(until), days, runs, entries });
  seed(NOW, 29, 19, ["intake"]); // Keep even the oldest seed inside the dev store's retention window.
  seed(TODAY - 3 * DAY + 26 * HOUR, 1, 1, ["intake"]);
  seed(TODAY - 14 * DAY + 12 * HOUR, 1, 3, [ARCHIVE]);
  seed(TODAY - 2 * DAY + HOUR, 1, 29, Array.from({ length: 29 }, (_, i) =>
    // The dev seed fails every sixth run. Give each failure its own group, and the rest to one big group with zero errors.
    i % 6 === 5 ? EDGES[Math.floor(i / 6)]! : "clean"));
  seed(TODAY - 2 * DAY + HOUR, 1, 4, ["review"]);
  // This one run was created at 02:00 UTC: in the 7-day UTC window but before its first New York midnight.
  seed(TODAY - 6 * DAY + 14 * HOUR, 1, 1, ["intake"]);
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  killAllDevServers(); // The harness only signals children started by this spec's worker.
  await browser?.close();
  await dev?.exited;
  if (ws) await rm(ws.dir, { recursive: true, force: true });
});

describe.each(SIZES)("Monitor fixes at $width × $height ($scheme)", ({ width, height, scheme }) => {
  const phone = width === 390;
  let watched: WatchedContext | undefined;
  let page: Page;
  const sheet = () => page.locator(SHEET);
  const byId = (id: string) => sheet().getByTestId(`monitor-${id}`);
  const rows = () => byId("table").locator("[data-monitor-breakdown-row]");
  const group = (key: string) => byId("split-legend").locator(`[data-split-group="${key}"]`);
  const legendKeys = () => byId("split-legend").locator("[data-split-group]")
    .evaluateAll((items) => items.map((item) => item.getAttribute("data-split-group")).sort());
  const runsKeys = () => byId("plot-runs").locator('[data-series^="runs:"], [data-bar^="runs:"]')
    .evaluateAll((items) => [...new Set(items.map((item) => (item.getAttribute("data-series") ?? item.getAttribute("data-bar"))!.slice(5)))].sort());
  const series = (chart: string, id: string) => byId(`plot-${chart}`).locator(`[data-series="${id}"]`);

  async function open() { return readAnalytics(page, () => page.locator(OPEN).click()); }
  async function controls() {
    if (phone && await byId("controls-summary").getAttribute("aria-expanded") === "false") await byId("controls-summary").click();
  }
  async function legend() {
    if (phone && await byId("split-summary").getAttribute("aria-expanded") === "false") await byId("split-summary").click();
  }
  async function splitEntry() {
    await controls();
    await byId("by").selectOption("entry");
    await byId("split-legend").waitFor();
    await legend();
  }
  async function custom(utc = false) {
    await controls();
    await readAnalytics(page, () => byId("since").fill(dateField(FROM, utc)));
    const answer = await readAnalytics(page, () => byId("until").fill(dateField(TO, utc)));
    expect(answer.window).toMatchObject({ since: ISO(FROM), until: ISO(TO) });
    expect(await byId("range-custom").isVisible()).toBe(true);
    return answer;
  }
  async function preset(range: "7d" | "30d") {
    await controls();
    return readAnalytics(page, () => byId(`range-${range}`).click());
  }
  async function reveal(target: Locator) {
    await target.waitFor({ state: "visible" });
    await target.evaluate((el) => {
      const dialog = el.closest<HTMLElement>('[data-testid="monitor-sheet"]');
      const header = dialog?.querySelector('[data-testid="monitor-head"]');
      if (dialog && header) dialog.scrollTop += el.getBoundingClientRect().top - dialog.getBoundingClientRect().top - header.getBoundingClientRect().height - 12;
    });
  }
  async function shot(state: string, target?: Locator) {
    if (target) await reveal(target);
    await page.screenshot({ path: path.join(SHOTS, `${state}-${width}-${scheme}.png`), caret: "initial" });
  }
  async function shotPages(state: string) {
    const { max, stride } = await sheet().evaluate((el) => ({ max: el.scrollHeight - el.clientHeight,
      stride: el.clientHeight - el.querySelector('[data-testid="monitor-head"]')!.getBoundingClientRect().height - 40 }));
    // Spread the overlap evenly so the last screenshot doesn't repeat almost all of the previous one.
    const steps = Math.ceil(max / stride);
    for (let i = 0; i <= steps; i++) {
      await sheet().evaluate((el, y) => { el.scrollTop = y; }, steps === 0 ? 0 : Math.round(i * max / steps));
      await shot(`${state}-p${i + 1}`);
    }
  }

  beforeEach(async () => {
    watched = await watchedContext(browser, { viewport: { width, height }, colorScheme: scheme, timezoneId: ZONE });
    page = await watched.context.newPage();
    page.setDefaultTimeout(8_000);
    await page.clock.setFixedTime(NOW);
    await page.goto(dev.link);
    await page.locator('[data-testid="entries-home"][data-state="ready"]').waitFor();
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(scheme);
  }, 30_000);

  afterEach(async () => {
    if (!watched) return;
    const { context, elsewhere, violations, errors } = watched;
    watched = undefined;
    await context.close();
    expect({ elsewhere, violations, errors }, "browser guard").toEqual({ elsewhere: [], violations: [], errors: [] });
  });

  it.runIf(phone)("shows the selected numeric metric on collapsed phone rows", async () => {
    await open();
    const data = tallies(await preset("30d"));
    const picker = byId("table-phone-sort");
    const sorts = [
      { value: "errorRate", label: "Error rate", image: "error-rate",
        metric: ({ errors, finished }: GroupTally) => errors / finished,
        text: ({ errors, finished }: GroupTally) => `${Number((100 * errors / finished).toFixed(1))}% · ${errors} of ${finished}` },
      { value: "runs", label: "Runs", image: "runs", metric: ({ runs }: GroupTally) => runs,
        text: ({ runs }: GroupTally) => `${runs}` },
      { value: "maxMs", label: "Max latency", image: "max-latency", metric: ({ maxMs }: GroupTally) => maxMs,
        text: ({ maxMs }: GroupTally) => maxMs < 1000 ? `${maxMs} ms` : `${Number((maxMs / 1000).toFixed(1))} s` }
    ] as const;
    for (const { value, label, image, metric, text } of sorts) {
      await picker.selectOption(value);
      expect(await picker.inputValue()).toBe(value);
      expect(await rows().count()).toBe(data.size);
      const ordered: number[] = [];
      for (const row of await rows().all()) {
        const key = (await row.getByTestId("monitor-row-pick").getAttribute("data-key"))!;
        const tally = data.get(key)!;
        ordered.push(metric(tally));
        const lead = row.locator(":scope > div > span").nth(1);
        const expected = `${label} ${text(tally)}`;
        expect(await row.locator("details").getAttribute("open")).toBeNull();
        const line = await lead.evaluate((el) => {
          const visibleText = [...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE);
          const rects = visibleText.flatMap((node) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return [...range.getClientRects()];
          });
          return { text: visibleText.map((node) => node.textContent).join(""),
            lines: new Set(rects.map((rect) => rect.top)).size, fits: el.scrollWidth <= el.clientWidth };
        });
        expect(line, `${key}: ${expected}`).toEqual({ text: expected, lines: 1, fits: true });
      }
      expect(ordered).toEqual([...ordered].sort((a, b) => b - a));
      await shot(`1-collapsed-${image}`, picker);
    }
  }, 30_000);

  it("gives large groups a fair shot and keeps the same chart strokes", async () => {
    await open();
    const long = await preset("30d");
    expect(long.buckets).toHaveLength(30);
    const counts = tallies(long);
    expect(counts.get("intake")!.runs).toBeGreaterThanOrEqual(17);
    expect(counts.get("clean")).toMatchObject({ runs: 25, errors: 0 });
    for (const edge of EDGES) expect(counts.get(edge)).toMatchObject({ runs: 1, errors: 1, finished: 1 });
    const metrics = [["tokens", "input"], ["tokens", "output"], ["latency", "p50"], ["latency", "p95"], ["latency", "p99"]] as const;
    const fixedColors = () => Promise.all(metrics.map(([chart, id]) => byId(`plot-${chart}`)
      .locator(`[data-series="${id}"], [data-bar="${id}"]`).first().evaluate((mark) => {
        const color = getComputedStyle(mark);
        return mark.hasAttribute("data-bar") ? color.fill : color.stroke;
      })));
    const fixed = await fixedColors();
    expect(new Set(fixed.slice(0, 2)).size).toBe(2);
    expect(new Set(fixed.slice(2)).size).toBe(3);

    await splitEntry();
    await byId("split-lines-runs").click();
    const before = await stroke(series("errors", "errors:clean"));
    await byId("split-lines-errors").click();
    expect(await byId("split-lines-errors").getAttribute("aria-pressed")).toBe("true");
    const fair = ["clean", ...EDGES.slice(0, 3), "intake"].sort();
    expect(await legendKeys()).toEqual(fair);
    expect(await runsKeys()).toEqual(fair);
    expect(await byId("split-legend").getByText(/^Error ranking: groups with 5\+ runs first\. Smaller groups fill open spots\./).isVisible()).toBe(true);
    expect(before).not.toBe("none");
    expect(await stroke(series("errors", "errors:clean"))).toBe(before);
    const intake = await stroke(series("errors", "errors:intake"));
    await shot("2-fair-error-leaders", byId("split-legend"));

    const short = await preset("7d");
    expect(tallies(short).has(ARCHIVE)).toBe(false);
    expect(await stroke(series("errors", "errors:clean"))).toBe(before);
    // intake shares its preferred slot with billing-archive; it keeps its stroke when billing-archive drops out.
    expect(await stroke(series("errors", "errors:intake"))).toBe(intake);
    await shot("2-short-range-strokes", byId("chart-runs"));

    await byId("by").selectOption("none");
    expect(await fixedColors()).toEqual(fixed);
    await splitEntry();
    expect(await stroke(series("errors", "errors:clean"))).toBe(before);
    await group("clean").getByTestId("monitor-split-only").click();
    expect(await byId("focus").innerText()).toContain(`Showing only entry clean: ${tallies(short).get("clean")!.runs} of ${short.total.runs} runs.`);
    expect(await stroke(series("errors", "errors"))).toBe(before);
    expect(await fixedColors()).toEqual(fixed);
    await shot("2-filtered-stroke", byId("focus"));
  }, 30_000);

  it("draws the top five by runs when the chosen group is missing, then draws the choice again", async () => {
    await open();
    expect(tallies(await preset("30d")).get(ARCHIVE)!.runs).toBe(3);
    const pick = rows().filter({ has: page.locator(`[data-testid="monitor-row-pick"][data-key="${ARCHIVE}"]`) }).getByTestId("monitor-row-plot");
    await pick.click();
    await expect.poll(() => pick.getAttribute("aria-pressed")).toBe("true");
    await expect.poll(() => runsKeys()).toEqual([ARCHIVE]);
    const before = await stroke(series("errors", `errors:${ARCHIVE}`));
    const answer = await custom();
    expect(answer.buckets).toHaveLength(1); // A one-bucket chart would otherwise suggest picking Hour.
    const inWindow = tallies(answer);
    expect(inWindow.has(ARCHIVE)).toBe(false);
    const top = [...inWindow].sort(([ka, a], [kb, b]) => b.runs - a.runs || ka.localeCompare(kb, "en")).slice(0, 5).map(([key]) => key).sort();
    expect(top).toHaveLength(5);
    expect(top).toContain("review");
    expect(await runsKeys()).toEqual(top);
    const note = byId("chosen-fallback");
    expect(await note.count()).toBe(1);
    expect(await note.innerText()).toBe("None of your chosen groups have runs in this range. Showing the top 5 by runs.");
    expect(await byId("charts").getByText(/No group lines shown|Pick Hour to see a line/i).count()).toBe(0);
    await shot("3-missing-chosen", note);

    await preset("30d");
    expect(await note.count()).toBe(0);
    expect(await runsKeys()).toEqual([ARCHIVE]);
    expect(await stroke(series("errors", `errors:${ARCHIVE}`))).toBe(before);
    await shot("3-restored-choice", byId("chart-runs"));
  }, 30_000);

  it("explains a day-window clock delta and clears it after each unrelated filter change", async () => {
    const local = await open();
    await controls();
    const clock = (which: "utc" | "local") => readAnalytics(page, () => byId(`clock-${which}`).click());
    const utc = await clock("utc");
    const note = byId("clock-note");
    expect(local.window.zone).toBe(ZONE);
    expect(utc.window.zone).toBeUndefined();
    expect(utc.window.since).toBe(ISO(TODAY - 6 * DAY));
    expect(utc.total.runs).toBe(local.total.runs + 1);
    expect(await note.count()).toBe(1);
    expect(await note.innerText()).toBe("Days start at midnight in UTC, so this range holds 1 more run than in your time.");
    expect(await byId("local-days").innerText()).toBe(`Window in your time: ${wall(utc.window.since)} – ${wall(utc.window.until)}.`);
    expect(await byId("stat-runs").locator("dd").first().innerText()).toBe(String(utc.total.runs));
    if (phone) await byId("controls-summary").click();
    await shot("4-utc-delta", byId("controls"));
    await controls();
    expect((await clock("local")).total.runs).toBe(local.total.runs);
    expect(await note.innerText()).toBe("Days start at midnight in your time, so this range holds 1 fewer run than in UTC.");
    expect(await byId("local-days").count()).toBe(0);

    await splitEntry(); // Same analytics query: only the on/off split preference changes.
    expect(await note.count()).toBe(0);
    await clock("utc");
    expect(await note.isVisible()).toBe(true);
    await readAnalytics(page, () => byId("bucket-hour").click());
    expect(await note.count()).toBe(0);
    await clock("local");
    expect(await note.isVisible()).toBe(true);
    await preset("30d");
    expect(await note.count()).toBe(0);
  }, 30_000);

  it("reaches Monitor from Home, holds and releases buckets in keyboard order, and keeps the custom filters", async () => {
    const ask = page.getByTestId("ask-box").first(), opener = page.locator(OPEN);
    // On a phone no box takes the focus by itself: that would open the on-screen keyboard over the page (input/touch-first.ts).
    await ask.waitFor();
    await expect.poll(() => focused(ask), { message: phone ? "Home leaves the focus alone on a phone" : "Home autofocus remains on the first ask box" }).toBe(!phone);
    await page.keyboard.press("Alt+Shift+M");
    expect(await focused(opener)).toBe(true);
    await checkRing(opener);
    expect(await sheet().count()).toBe(0);
    await shot("5-home-shortcut");
    await readAnalytics(page, () => page.keyboard.press("Enter"));
    expect(await focused(byId("close"))).toBe(true);
    await checkRing(byId("close"));

    async function tabTo(target: Locator) {
      for (let i = 0; i < 90; i++) {
        await page.keyboard.press("Tab");
        const active = sheet().locator(":focus");
        expect(await active.count(), "Tab stays in the Monitor sheet").toBe(1);
        await checkRing(active);
        if (await focused(target)) return;
      }
      throw new Error(`Tab never reached ${target.toString()}`);
    }

    const plot = byId("plot-runs");
    await tabTo(plot);
    const held = sheet().locator("[data-held-actions]");
    const checkHold = async (chart: string) => {
      const actions = byId(`chart-${chart}`).locator("[data-held-actions]");
      expect(await actions.getByText(/^Held:/).isVisible()).toBe(true);
      expect(await actions.getByRole("button", { name: "Clear held bucket", exact: true }).isVisible()).toBe(true);
      expect(await byId(`plot-${chart}`).locator("[data-held-band]").count()).toBe(1);
    };
    await page.keyboard.press("Enter");
    await checkHold("runs");
    await shot("6-enter-holds", byId("chart-runs"));
    await page.keyboard.press("Enter");
    expect(await held.count()).toBe(0);
    await page.keyboard.press("Space");
    await checkHold("runs");
    await page.keyboard.press("Space");
    expect(await held.count()).toBe(0);

    await controls();
    await readAnalytics(page, () => byId("clock-utc").click());
    await custom(true);
    const saved = await readAnalytics(page, () => byId("bucket-hour").click());
    await readAnalytics(page, () => byId("by").selectOption("model"));
    await byId("close").focus(); // Start the next Tab walk at the sheet's first stop, not at the last edited control.
    await tabTo(plot);
    // Make a different plot the last one visited, so Escape cannot just return to the first.
    const lastPlot = byId("plot-errors");
    await page.keyboard.press("ArrowDown");
    expect(await focused(lastPlot)).toBe(true);
    await checkRing(lastPlot);
    await page.keyboard.press("Space");
    await checkHold("errors");
    await tabTo(byId("cost-info"));
    await page.keyboard.press("Enter");
    const cost = sheet().locator("#monitor-cost-details");
    expect(await cost.isVisible()).toBe(true);
    await shot("6-space-held-cost-open", byId("stat-cost"));

    await page.keyboard.press("Escape");
    expect(await cost.isVisible()).toBe(false);
    expect(await focused(byId("cost-info"))).toBe(true);
    await checkHold("errors");
    await page.keyboard.press("Escape");
    expect(await held.count()).toBe(0);
    expect(await focused(byId("cost-info"))).toBe(true);
    await page.keyboard.press("Escape");
    expect(await focused(lastPlot)).toBe(true);
    await checkRing(lastPlot);
    await shot("6-escape-to-plot", byId("chart-errors"));
    await page.keyboard.press("Escape");
    expect(await sheet().count()).toBe(0);
    expect(await focused(opener)).toBe(true);

    const reopened = await readAnalytics(page, () => page.keyboard.press("Enter"));
    expect(reopened.window).toEqual({ ...saved.window, by: "model" });
    expect(reopened.total).toEqual(saved.total);
    if (phone) {
      expect(await byId("controls-summary").innerText()).toBe("Custom · Hour · UTC · Split by Model");
      await tabTo(byId("controls-summary"));
      await page.keyboard.press("Enter");
    }
    expect(await byId("range-custom").isVisible()).toBe(true);
    expect(await byId("since").inputValue()).toBe(dateField(FROM, true));
    expect(await byId("until").inputValue()).toBe(dateField(TO, true));
    expect(await byId("bucket-hour").getAttribute("aria-checked")).toBe("true");
    expect(await byId("clock-utc").getAttribute("aria-checked")).toBe("true");
    expect(await byId("by").inputValue()).toBe("model");
    expect(await byId("split-legend").isVisible()).toBe(true);
    await tabTo(plot);
    await tabTo(byId("close")); // Completes the forward circuit through charts and the breakdown.
    await checkRing(byId("close"));
    await page.keyboard.press("Shift+Tab");
    const last = phone ? byId("table").locator('summary[aria-label="Metrics for total"]') : rows().last().getByTestId("monitor-row-plot");
    expect(await focused(last)).toBe(true);
    await checkRing(last);
    await shotPages("6-reopened-tab-pass");
  }, 60_000);
});
