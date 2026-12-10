// Lane U3, slice S1, LIVE (STUDIO-10X §14 "Two model modes", §15.0, P5): the Support sample on vertex:gemini-3.5-flash
// against the BUILT `omega dev`, and the map puts what each step really did on its node while the conversation goes.
// It runs only when asked (STUDIO_E2E_LIVE=1) with a Vertex credential file to pass through
// (GOOGLE_APPLICATION_CREDENTIALS, never printed), and only where the samples project exists (the repository's
// packages/studio/samples/support-desk, lane L5's, or STUDIO_U3_SAMPLES). One browser engine (STUDIO_E2E_ENGINES, first
// one); one turn, two model calls at most. Results are labelled live; evidence goes to `.omega/studio-10x/s1-u3/`.

import { cpSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, linkProjectModules, REPO, startDev, watchedContext, type DevServer, type WatchedContext } from "./harness.js";
import { decide, go, mapCards, mapEdges, shootState, startRun, waitForRun } from "./u3-map.js";

const SAMPLES = process.env.STUDIO_U3_SAMPLES ?? path.join(REPO, "packages", "studio", "samples", "support-desk");
const CREDENTIALS = process.env.STUDIO_E2E_LIVE === "1" ? process.env.GOOGLE_APPLICATION_CREDENTIALS : undefined;
const RUNS = CREDENTIALS !== undefined && existsSync(SAMPLES);
const DROPPED = /^(OTEL_|OMEGA_TRACE|FI_|OMEGA_VERTEX)|_API_KEY$|_TOKEN$|^GOOGLE_|^VERTEX|^ANTHROPIC|^OPENAI|^GEMINI|^BROWSER$/;
const engine = e2eEngines()[0]!;

/** A copy of the samples project with a temp HOME/XDG/git config; the only credential passed is the Vertex key file. */
async function liveWorkspace(): Promise<{ readonly project: string; readonly env: NodeJS.ProcessEnv }> {
  const dir = realpathSync(await mkdtemp(path.join(process.env.STUDIO_U3_TMP ?? tmpdir(), "omega-studio-u3-live-")));
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !DROPPED.test(key))),
    HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"), XDG_STATE_HOME: path.join(dir, "xdg-state"), GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"),
    OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off", GOOGLE_APPLICATION_CREDENTIALS: CREDENTIALS
  };
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) mkdirSync(env[key]!, { recursive: true });
  const project = path.join(dir, "support-desk");
  cpSync(SAMPLES, project, { recursive: true, filter: (source) => !source.includes(`${path.sep}.omega`) });
  linkProjectModules(project);
  return { project, env };
}

describe.skipIf(!RUNS)(`U3 the map, live: the Support sample on vertex:gemini-3.5-flash in ${engine}`, () => {
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    const ws = await liveWorkspace();
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
  });

  async function openPage(): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    return { watched, page };
  }

  const waitCard = (page: Page, nodeId: string, status: string, timeout = 90_000) => page.waitForFunction(
    ([id, wanted]) => document.querySelector(`[data-testid="studio-node"][data-node-id="${id}"]`)?.getAttribute("data-status") === wanted,
    [nodeId, status] as const, { timeout });

  it("one turn: each card says what its step really did, the reply step waits exactly while the conversation does, and the answer names the order", async () => {
    const thread = await dev.api("/studio/v1/threads", { entryId: "support", name: "U3 live" });
    const { watched, page } = await openPage();
    const runId = await startRun(dev, `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { message: "My order A-1001 never arrived" } });
    await go(page, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
    await page.waitForSelector('[data-testid="studio-node"]');
    const before = await mapCards(page);
    expect(before.lookup).toMatchObject({ name: "Look up order", kind: "Tool" });
    expect(before.draft).toMatchObject({ name: "Draft reply", kind: "Agent" });

    // Draft reply decides the route; Write the reply then asks before it writes the note (or refunds).
    await waitCard(page, "draft", "done");
    // A step's output reaches its card with the run's record of it (read again whenever the run moves on).
    await expect.poll(async () => (await mapCards(page)).draft?.line2 ?? "", { timeout: 90_000, interval: 250 }).toMatch(/^route: "(note|refund|answer)"$/);
    const decided = await mapCards(page);
    expect(decided.lookup?.status).toBe("done");
    expect(decided.lookup?.line2, "the lookup's own result, not a runtime record").toMatch(/^✓ /);
    const route = /route: "(\w+)"/.exec(decided.draft!.line2!)![1]!;
    if (route !== "answer") {
      await waitCard(page, "reply", "waiting");
      expect((await dev.api(`/studio/v1/threads/${encodeURIComponent(thread.id)}`)).status, "the conversation waits").toBe("waiting");
      const waiting = await mapCards(page);
      expect(waiting.reply).toMatchObject({ word: "Waiting for you" });
      expect(Object.values(waiting).filter((card) => card.status === "waiting").map((card) => card.id)).toEqual(["reply"]);
      await shootState(page, engine, "live-01-waiting-for-you", () => waitCard(page, "reply", "waiting"), watched.violations);
      await decide(dev, runId, "approve");
    }
    const run = await waitForRun(dev, runId, "succeeded", 120_000);
    await waitCard(page, "final", "done");
    expect((await dev.api(`/studio/v1/threads/${encodeURIComponent(thread.id)}`)).status).toBe("idle");
    const done = await mapCards(page);
    for (const id of ["input", "lookup", "draft", "reply", "final"]) expect(done[id]?.word, id).toBe("Done");
    // P5 on the map: the answer's preview (whole text one hover away) names the order asked about.
    const answer = done.final!.line2Title ?? done.final!.line2 ?? "";
    expect(answer).toContain("A-1001");
    const output = JSON.stringify(run.output);
    expect(output).toContain("A-1001");
    for (const card of Object.values(done)) expect(card.text, `${card.id}: no tokens, cost or ids`).not.toMatch(/tokens?\b|\$\d|run_|workflow_run|agentId/);
    const edges = await mapEdges(page);
    expect(edges.every((edge) => edge.taken && edge.width === 2 && edge.drawn)).toBe(true);
    await shootState(page, engine, `live-02-answered-${route}`, () => waitCard(page, "final", "done"), watched.violations);
    expect(watched.errors).toEqual([]);
    expect(watched.elsewhere, "the page itself never leaves the machine (the model call is the server's)").toEqual([]);
    expect(watched.violations).toEqual([]);
    await watched.context.close();
  }, 300_000);
});
