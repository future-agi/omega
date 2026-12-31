// The page of an agent requests no JS or CSS beyond its first view (build/budgets.mjs AGENT_DEFINITION, recorded in
// asset-manifest.json) from a cold load until it has been quiet for a while: Chat does not request the map, and a drawer's
// chunk is requested when the drawer opens. Then it asks for the rest of its code, so a page that stays open while Omega is
// replaced still opens each sheet of an answer's ⋯; one whose code it did not get in time says to reload the page. The built
// omega dev on a copy of the Studio fixture; the replaced Omega is its answer to the old files, 404.
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { StudioClient } from "@omega/studio-protocol/client";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routeHash } from "../src/router/routes.js";
import { STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import {
  e2eEngines,
  launchEngine,
  REPO,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
  type WatchedContext,
} from "./harness.js";

interface Asset {
  readonly name: string;
  readonly initial: boolean;
  readonly agent?: boolean;
}
let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let firstView: ReadonlySet<string>;
/** The hashed file of a chunk, by its module's name, as the page's own retry looks it up. */
let chunk: (name: string) => string;
/** An answer of a graph, whose ⋯ offers every sheet. */
let answer: string;

beforeAll(async () => {
  const app = path.join(REPO, "packages/studio-ui/dist/app");
  const { files } = JSON.parse(await readFile(path.join(app, "asset-manifest.json"), "utf8")) as {
    readonly files: readonly Asset[];
  };
  firstView = new Set(
    files.filter((file) => file.initial || file.agent === true).map((file) => file.name),
  );
  const html = await readFile(path.join(app, "index.html"), "utf8");
  chunk = (name) => {
    const file = new RegExp(` data-${name}="([^"]+)"`).exec(html)?.[1];
    if (file === undefined) throw new Error(`no chunk ${name}`);
    return file;
  };
  ws = await workspace("agent-first-view");
  dev = await startDev(ws.project, ws.env);
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  const { id: threadId } = await client.createThread({ entryId: "router" });
  const { id: runId } = await client.runOnThread(threadId, {
    input: { question: "Which route is this?" },
  });
  answer = routeHash({ kind: "thread", threadId, runId, xray: 0 });
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await dev?.exited;
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

/** The JS and CSS files the page requests from now on. */
function requests(page: Page): Set<string> {
  const names = new Set<string>();
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/^\/assets\/[\w-]+\.(js|css)$/.test(pathname)) names.add(pathname.slice("/assets/".length));
  });
  return names;
}

/** The sheets of an answer's ⋯: the item, the sheet's name and its chunk. */
const SHEETS = [
  ["subagents", "Subagents", "subagentsview"],
  ["record", "Run record", "auditdrawer"],
  ["edit-state", "Edit state", "editstatedrawer"],
  ["compare-run-checkpoints", "Compare checkpoints across runs", "checkpointcompare"],
  ["thread-history", "Thread state history", "threadhistorydrawer"],
  ["memory", "Memory", "memorydrawer"],
  ["output", "Program output", "outputdrawer"],
  ["evaluators", "Evaluators", "evaluatorssheet"],
  ["keyed-store", "Keyed store", "keyedstoresheet"],
] as const;

/** Omega was replaced by another build: it no longer has these files of the page. */
const replaced = (page: Page, files: RegExp) =>
  page.route(files, (route) =>
    route.fulfill({ status: 404, contentType: "text/plain", body: "not found" }),
  );

describe.each(e2eEngines())("an agent's first view in %s", (engine) => {
  let browser: Browser;
  let watched: WatchedContext;
  beforeAll(async () => {
    browser = await launchEngine(engine, ws.env);
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it.each([
    { entry: "support", view: "Chat", map: false },
    { entry: "tree", view: "a task tree", map: false },
    { entry: "router", view: "a graph", map: true },
  ])(
    "$view requests nothing beyond it, and the map only where one is drawn",
    async ({ entry, map }) => {
      watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      try {
        // The key of the link stays with the tab; the agent then opens from a cold cache.
        const page = await watched.context.newPage();
        await page.goto(dev.link);
        await page.locator(S.entriesHome).waitFor();
        const requested = requests(page);
        await page.evaluate((id) => {
          window.location.hash = `#/e/${id}`;
        }, entry);
        await page
          .locator(map ? '[data-testid="map-pane"] .react-flow__node' : "main h1")
          .first()
          .waitFor({ state: "attached" });
        // The page holds its event stream open, so the network is not idle: a fixed settle after ready.
        await page.waitForTimeout(2_000);
        expect(
          [...requested].filter((name) => !firstView.has(name)),
          "JS and CSS outside the first view",
        ).toEqual([]);
        expect(requested.has(chunk("entryscreen"))).toBe(true);
        expect(requested.has(chunk("canvas"))).toBe(map);

        if (map) {
          const drawer = chunk("evaluatorssheet");
          expect(requested.has(drawer)).toBe(false);
          await page.getByRole("button", { name: "Evaluators…", exact: true }).first().click();
          await page.getByRole("dialog", { name: "Evaluators" }).waitFor();
          await expect.poll(() => requested.has(drawer)).toBe(true);
        }
      } finally {
        await watched.context.close();
      }
    },
    90_000,
  );

  it("asks for its sheets once it is quiet, and opens each after Omega was replaced", async () => {
    watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.locator(S.entriesHome).waitFor();
      const requested = requests(page);
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, answer);
      await page.locator('[data-testid="map-pane"] .react-flow__node').first().waitFor();
      expect(SHEETS.filter(([, , name]) => requested.has(chunk(name)))).toEqual([]);
      await expect
        .poll(() => SHEETS.filter(([, , name]) => !requested.has(chunk(name))), {
          timeout: 40_000,
        })
        .toEqual([]);
      // The link to a run's project is a part of the run record with a chunk of its own.
      await expect.poll(() => requested.has(chunk("lazy-pages"))).toBe(true);
      await page.waitForTimeout(1_000);

      await replaced(page, /\/assets\/[^?]*\.js/);
      for (const [item, name] of SHEETS) {
        await turnAction(page, item);
        const sheet = page.getByRole("dialog", { name, exact: true });
        await sheet.waitFor();
        await expect.poll(() => sheet.getAttribute("aria-busy")).not.toBe("true");
        expect(await sheet.getByText(/did not load/).count(), name).toBe(0);
        await sheet
          .getByRole("button", { name: /^Close/ })
          .first()
          .click();
        await sheet.waitFor({ state: "detached" });
      }
      expect(watched.errors).toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 120_000);

  it("offers to reload the page when Omega was replaced before a sheet's code was there", async () => {
    watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await watched.context.newPage();
      await replaced(page, new RegExp(`/assets/${chunk("auditdrawer")}`));
      await page.goto(dev.link);
      await page.locator(S.entriesHome).waitFor();
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, answer);
      await page.locator('[data-testid="map-pane"] .react-flow__node').first().waitFor();
      await turnAction(page, "record");
      const sheet = page.getByRole("dialog", { name: "Run record", exact: true });
      const reload = sheet.getByRole("button", { name: "Reload the page", exact: true });
      await reload.waitFor();
      expect(await sheet.getByText(/^Omega was updated after you opened this page/).count()).toBe(
        1,
      );
      expect(await page.getByText("Something went wrong in Omega Studio").count()).toBe(0);

      await page.unrouteAll({ behavior: "wait" });
      await Promise.all([page.waitForEvent("domcontentloaded"), reload.click()]);
      await page.locator('[data-testid="map-pane"] .react-flow__node').first().waitFor();
      await turnAction(page, "record");
      await sheet.locator(S.chainStatus).waitFor();
      expect(await reload.count()).toBe(0);
    } finally {
      await watched.context.close();
    }
  }, 90_000);

  it("keeps the run record when only the code of its project link is gone", async () => {
    watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await watched.context.newPage();
      await replaced(page, new RegExp(`/assets/${chunk("lazy-pages")}`));
      await page.goto(dev.link);
      await page.locator(S.entriesHome).waitFor();
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, answer);
      await page.locator('[data-testid="map-pane"] .react-flow__node').first().waitFor();
      await turnAction(page, "record");
      const sheet = page.getByRole("dialog", { name: "Run record", exact: true });
      await sheet.getByText("The run's project did not load.", { exact: true }).waitFor();
      await sheet.locator(S.chainStatus).waitFor();
      expect(await page.getByText("Something went wrong in Omega Studio").count()).toBe(0);
    } finally {
      await watched.context.close();
    }
  }, 60_000);
});
