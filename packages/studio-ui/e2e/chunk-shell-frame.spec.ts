import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator } from "playwright";
import { STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { launchEngine, REPO, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const appDir = path.join(REPO, "packages/studio-ui/dist/app");
const output = path.join(process.env.STUDIO_E2E_ARTIFACTS ?? path.join(REPO, ".omega"), "ome88-shell");
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const entryId = "tree";

interface Read {
  readonly method: "GET" | "POST";
  readonly pathname: string | RegExp;
}
const get = (pathname: Read["pathname"]): Read => ({ method: "GET", pathname });
const post = (pathname: string): Read => ({ method: "POST", pathname });
const matchesPath = (read: Read, pathname: string) =>
  typeof read.pathname === "string" ? read.pathname === pathname : read.pathname.test(pathname);

// Use loaded-view-only markers; the shared frame and loading line also occur in the initial bundle.
const cases = [
  { id: "runs", menu: "Runs…", marker: "Delete this run?", frame: ".sheet.preset-sheet.runs-sheet[role=dialog]",
    title: "h2.sheet-title", loading: "Loading runs…", reads: [get("/studio/v1/runs")] },
  { id: "evaluators", menu: "Evaluators…", marker: "Loading experiment usage", frame: ".sheet.preset-sheet.evaluators-sheet[role=dialog]",
    title: "h2.sheet-title", loading: "Loading evaluators…", reads: [get("/studio/v1/evaluators"), get(`/studio/v1/entries/${entryId}`), get("/studio/v1/experiments")] },
  { id: "memory", menu: "Memory", marker: "Could not read memories.", frame: 'aside.drawer.memory-drawer[role=dialog][data-testid="memory-drawer"]',
    title: "h2.panel-title", loading: "Reading memories…", reads: [get(/^\/studio\/v1\/runs\/[^/]+\/memory$/)] },
  { id: "keyed-store", menu: "Keyed store…", marker: "Keep for must be a whole number", frame: 'aside.drawer.memory-drawer[role=dialog][data-testid="keyed-store-sheet"]',
    title: "h2.panel-title", loading: "Reading the keyed store…", reads: [post("/studio/v1/store/namespaces"), post("/studio/v1/store/items/search")] }
] as const;

type Sheet = (typeof cases)[number]["id"];
const shot = (sheet: Sheet, width: number, phase: "held" | "open") => path.join(output, `${sheet}-${width}-${phase}.png`);
const shots = viewports.flatMap(({ width }) => cases.flatMap(({ id }) => [shot(id, width, "held"), shot(id, width, "open")]));
const measurementsPath = path.join(output, "measurements.json");

interface Snapshot {
  readonly frame: { top: number; height: number; x: number; width: number };
  readonly title: { top: number; left: number; height: number; width: number };
  readonly busy: string | null;
  readonly loading: string | null;
}
interface Measurement {
  readonly sheet: Sheet;
  readonly width: number;
  readonly shell: Snapshot;
  readonly firstFrame: Snapshot;
  readonly nodeReplacementDetected: boolean;
  readonly match: boolean;
}
const measurements: Measurement[] = [];

function gate() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
}

function observeSwap(shell: Locator, selectors: { frame: string; title: string }) {
  return shell.evaluateHandle((original, { frame, title }) => {
    const measure = (element: Element): Snapshot => {
      const heading = element.querySelector(title);
      if (heading === null) throw new Error(`Missing heading: ${title}`);
      const card = element.getBoundingClientRect(), text = heading.getBoundingClientRect();
      return {
        frame: { top: card.top, height: card.height, x: card.x, width: card.width },
        title: { top: text.top, left: text.left, height: text.height, width: text.width },
        busy: element.getAttribute("aria-busy"),
        loading: element.querySelector('[role="status"]')?.textContent ?? null
      };
    };
    const shell = measure(original);
    let replacement: Snapshot | undefined;
    const observer = new MutationObserver(() => {
      const next = document.querySelector(frame);
      if (next !== null && next !== original) {
        replacement = measure(next);
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return {
      async finish() {
        // First reads have started. If React kept the node, sample it on the next animation frame.
        if (replacement === undefined) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        observer.disconnect();
        if (replacement !== undefined) return { shell, firstFrame: replacement, nodeReplacementDetected: true };
        if (document.querySelector(frame) !== original) throw new Error(`Frame disappeared: ${frame}`);
        return { shell, firstFrame: measure(original), nodeReplacementDetected: false };
      }
    };
  }, { frame: selectors.frame, title: selectors.title });
}

const differences = (shell: Snapshot, sheet: Snapshot) => ({
  "frame.top": Math.abs(shell.frame.top - sheet.frame.top),
  "frame.height": Math.abs(shell.frame.height - sheet.frame.height),
  "frame.x": Math.abs(shell.frame.x - sheet.frame.x),
  "frame.width": Math.abs(shell.frame.width - sheet.frame.width),
  "title.top": Math.abs(shell.title.top - sheet.title.top),
  "title.left": Math.abs(shell.title.left - sheet.title.left),
  "title.height": Math.abs(shell.title.height - sheet.title.height),
  "title.width": Math.abs(shell.title.width - sheet.title.width)
});

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;
const chunks = new Map<Sheet, string>();

beforeAll(async () => {
  await mkdir(output, { recursive: true });
  await Promise.all([...shots, measurementsPath].map((file) => rm(file, { force: true })));
  const manifest = JSON.parse(await readFile(path.join(appDir, "asset-manifest.json"), "utf8")) as {
    files: { name: string; initial: boolean }[];
  };
  const candidates = await Promise.all(manifest.files.filter(({ initial, name }) => !initial && name.endsWith(".js"))
    .map(async ({ name }) => ({ name, source: await readFile(path.join(appDir, "assets", name), "utf8") })));
  for (const item of cases) {
    const matches = candidates.filter(({ source }) => source.includes(item.marker));
    expect(matches.map(({ name }) => name), `non-initial chunk for ${item.id}`).toHaveLength(1);
    chunks.set(item.id, matches[0]!.name);
  }
  ws = await workspace("chunk-shell-frame");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  await writeFile(measurementsPath, `${JSON.stringify(measurements, null, 2)}\n`);
  const missing = (await Promise.all(shots.map(async (file) =>
    await stat(file).then((info) => info.isFile() && info.size > 0, () => false) ? null : file))).filter(Boolean);
  expect(missing, "missing or empty frame screenshots").toEqual([]);
});

describe.each(viewports)("chunk shell geometry in Chromium at $width × $height", (viewport) => {
  let watched: WatchedContext;
  beforeAll(async () => {
    watched = await watchedContext(browser, { viewport });
    watched.context.setDefaultTimeout(15_000);
  });
  afterAll(async () => { await watched?.context.close(); });

  it.each(cases)("opens $id in the loading shell's frame", async (item) => {
    const page = await watched.context.newPage();
    const chunk = gate(), data = gate();
    const asset = `${dev.url}/assets/${chunks.get(item.id)}`;
    let chunkRequested = false, holdReads = false;
    const seen = new Set<Read>();
    const { width } = viewport;
    try {
      await page.route(asset, async (route) => {
        chunkRequested = true;
        await chunk.held;
        await route.continue();
      });
      await page.route((url) => url.origin === dev.url && item.reads.some((read) => matchesPath(read, url.pathname)), async (route) => {
        const { pathname } = new URL(route.request().url());
        const read = item.reads.find((read) => read.method === route.request().method() && matchesPath(read, pathname));
        if (holdReads && read !== undefined) {
          seen.add(read);
          await data.held;
        }
        await route.continue();
      });
      // The import starts at boot. Do not wait for the page's load event with an asset paused.
      await page.goto(dev.link, { waitUntil: "domcontentloaded" });
      await page.locator(S.entriesHome).waitFor();
      await page.locator(S.entryRow(entryId)).click();
      if (item.id === "memory") {
        await page.locator(S.inputEditor).getByLabel("Version", { exact: true }).fill("2.4.0");
        await page.locator(S.runSubmit).click();
        await waitForRunStatus(page, "succeeded");
      } else {
        await page.getByTestId("input-panel").getByRole("button", { name: "Close panel", exact: true }).click();
      }
      await expect.poll(() => chunkRequested, { timeout: 10_000 }).toBe(true);
      await page.locator(S.runMenu).click();
      holdReads = true;
      await page.getByRole("menuitem", { name: item.menu, exact: true }).click();
      // A sheet asks for its chunk as it opens.
      await expect.poll(() => chunkRequested, { timeout: 10_000 }).toBe(true);
      const frame = page.locator(item.frame);
      const loadingLine = frame.getByRole("status").filter({ hasText: item.loading });
      await loadingLine.waitFor({ state: "visible" });
      expect(await frame.getAttribute("aria-busy")).toBe("true");
      expect(seen.size).toBe(0);
      await page.screenshot({ path: shot(item.id, width, "held") });
      const observer = await observeSwap(frame, item);
      chunk.release();
      await expect.poll(() => seen.size, { timeout: 10_000 }).toBe(item.reads.length);
      const swap = await observer.evaluate((probe) => probe.finish());
      await observer.dispose();
      await loadingLine.waitFor({ state: "visible" });
      expect(await frame.getAttribute("aria-busy")).toBe("true");
      await page.screenshot({ path: shot(item.id, width, "open") });

      const deltas = differences(swap.shell, swap.firstFrame);
      measurements.push({ sheet: item.id, width, ...swap, match: Object.values(deltas).every((delta) => delta <= 1) });
      expect(swap.firstFrame.busy).toBe("true");
      expect(swap.firstFrame.loading).toBe(item.loading);
      for (const [field, delta] of Object.entries(deltas)) {
        expect.soft(delta, `${item.id} at ${width}px: ${field} delta in CSS pixels`).toBeLessThanOrEqual(1);
      }
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
    } finally {
      chunk.release();
      data.release();
      await page.unrouteAll({ behavior: "wait" });
      await page.close();
    }
  }, 60_000);
});
