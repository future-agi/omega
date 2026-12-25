// The page of an agent requests no JS or CSS beyond its first view (build/budgets.mjs AGENT_DEFINITION, recorded in
// asset-manifest.json) from a cold load to the moment it has been idle for a while: Chat does not request the map, and a
// drawer's chunk is requested when the drawer opens. The built omega dev on a copy of the Studio fixture.
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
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
});
