// Every address of the page (router/routes.ts), opened by its link and reloaded, end to end against the BUILT `omega dev`.
// The loading layer of index.html lies over the whole page until the first view takes it away: a kind of page that forgets
// to do so looks empty and takes no click, although everything is there underneath.
import { rm } from "node:fs/promises";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseRoute, type StudioPageRoute } from "../src/router/routes.js";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

interface Address {
  readonly hash: string;
  /** What stands on the page when it is there. */
  readonly shows: string;
}
/** The things the addresses name. */
interface Made {
  readonly project: string;
  readonly thread: string;
  readonly run: string;
}

const PROJECTS = '[data-testid="projects-page"]';
const PROJECT = '[data-testid="project-page"]';
const RUNS = '[data-testid="runs-page"]';
const CHAT = '[data-testid="chat-view"]';
// By kind of page, so that a new kind does not compile until its address stands here.
const ADDRESSES: Readonly<Record<StudioPageRoute["kind"], (made: Made) => readonly Address[]>> = {
  home: () => [
    { hash: "#/", shows: S.entriesHome },
    { hash: "#/no-such-page", shows: S.entriesHome },
  ],
  projects: () => [{ hash: "#/projects", shows: PROJECTS }],
  project: ({ project }) => [
    { hash: `#/projects/${project}`, shows: PROJECT },
    { hash: "#/projects/no-such-project", shows: PROJECT },
  ],
  runs: ({ project }) => [
    { hash: "#/runs", shows: RUNS },
    { hash: "#/runs?status=waiting", shows: RUNS },
    { hash: "#/runs?project=none", shows: RUNS },
    { hash: `#/runs?project=${project}&status=succeeded`, shows: RUNS },
  ],
  entry: ({ run }) => [
    { hash: "#/e/support", shows: CHAT },
    { hash: "#/a/support", shows: CHAT },
    { hash: "#/e/support?view=graph", shows: '[data-testid="agent-graph"]' },
    { hash: "#/e/tree", shows: '[data-testid="run-menu"]' },
    { hash: `#/e/support?run=${run}&view=trace`, shows: '[data-testid="run-trace-screen"]' },
    { hash: "#/e/no-such-agent", shows: '[data-testid="entry-error"]' },
  ],
  thread: ({ thread, run }) => [
    { hash: `#/t/${thread}`, shows: CHAT },
    { hash: `#/a/support/c/${thread}`, shows: CHAT },
    { hash: `#/t/${thread}?run=${run}&view=graph`, shows: '[data-testid="agent-graph"]' },
    { hash: "#/t/no-such-chat", shows: '[data-testid="screen-missing"]' },
  ],
};
const KINDS = Object.keys(ADDRESSES) as StudioPageRoute["kind"][];

describe.each(e2eEngines())("an address opened by its link in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let page: Page;
  let made: Made;

  beforeAll(async () => {
    ws = await workspace(`open-cold-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    page = await context.newPage();
    // The key goes to this tab once, with the link that omega dev prints; every address after it is one without a key.
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.locator('[data-testid="chat-input"]').fill("Hello");
    await page.locator('[data-testid="chat-send"]').click();
    await page.waitForSelector(
      '[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]',
      { timeout: 30_000 },
    );
    const chat = parseRoute(new URL(page.url()).hash);
    if (chat.kind !== "thread" || chat.runId === undefined)
      throw new Error(`The chat has no address of its own: ${page.url()}`);
    const project = await dev.api<{ id: string }>("/studio/v1/projects", { name: "Returns" });
    made = { thread: chat.threadId, run: chat.runId, project: project.id };
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  /** The page is there: no loading layer, what the address names in sight, and a click reaches the header. */
  const opened = async ({ hash, shows }: Address, how: string) => {
    await page.waitForSelector(shows, { state: "attached", timeout: 15_000 });
    await expect
      .poll(() => page.locator("#root > .studio-boot").count(), {
        message: `${hash} ${how}: the loading layer goes away`,
        timeout: 5_000,
      })
      .toBe(0);
    expect(await page.locator(shows).first().isVisible(), `${hash} ${how}`).toBe(true);
    await page.locator('[data-testid="brand"]').click({ trial: true, timeout: 5_000 });
  };

  it.each(KINDS)(
    "shows its page, and again after a reload: %s",
    async (kind) => {
      for (const address of ADDRESSES[kind](made)) {
        if (address.hash !== "#/no-such-page")
          expect(parseRoute(address.hash).kind, address.hash).toBe(kind);
        // From another place, so the browser loads the page anew: from Studio itself only the hash would change.
        await page.goto("about:blank");
        await page.goto(`${dev.url}/${address.hash}`);
        await opened(address, "by its link");
        await page.reload();
        await opened(address, "after a reload");
      }
    },
    120_000,
  );
});
