// W14's handoff overlay and team views in Chromium, Firefox and WebKit against the BUILT `omega dev` on a copy of the
// Studio fixture project. The fixture's `handoffs` team (triage -> researcher -> writer) declares its routes in the
// agent specs; its agents share one function model (scripted, deterministic). Nothing else is faked: the team runs in
// omega dev's worker, each `agent.task.delegated` the runner records is stored in the run's log, and the page draws it.
// Every non-loopback request is aborted and recorded.
//
//   1. fake-detector: the routes are drawn whenever the team declares handoffs (STUDIO-10X §6.5 cuts the corner toggle);
//      they equal exactly the routes this test works out from the specs in the graph document (each agent's handoffs and
//      policy targets, to the nodes running them), with a lock on exactly the requireApproval ones.
//   2. A run draws each delegation's route once: watched at every animation frame, a route's count only ever goes
//      0 -> 1, and after the run every route's count equals the delegations the server stored along it.
//   3. `team` and `handoffs` render one agent node per member; an agent's About tab says its instructions, tools and
//      the agents it may hand off to.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, startRun, STUDIO_SELECTORS, waitForRunStatus } from "../src/testing/page-objects.js";
import {
  artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const QUESTION = "Where is my refund for order A-1001?";
const H = {
  toggle: '[data-testid="handoffs-toggle"]',
  route: '[data-testid="handoff-route"]',
  handle: (from: string, to: string) => `[data-testid="handoff-route"][data-from-node="${from}"][data-to-node="${to}"] [data-testid="handoff-handle"]`,
  card: '[data-testid="handoff-card"]',
  agentNode: '[data-testid="studio-node"].kind-agent'
} as const;

interface RouteOnPage { from: string; to: string; locked: boolean; locks: number; delegations: number }

function routesOnPage(page: Page): Promise<RouteOnPage[]> {
  return page.evaluate(() => [...document.querySelectorAll<SVGGElement>('[data-testid="handoff-route"]')].map((route) => ({
    from: route.dataset.fromNode!, to: route.dataset.toNode!, locked: route.dataset.locked === "true",
    locks: route.querySelectorAll('[data-testid="handoff-lock"]').length, delegations: Number(route.dataset.delegations)
  })).sort((a, b) => `${a.from}>${a.to}`.localeCompare(`${b.from}>${b.to}`)));
}

/** The routes the specs declare, worked out here from the graph document's inline agent specs. */
function declaredRoutes(graph: { nodes: Array<{ id: string; kind: string; config: Record<string, any> | null }> }): RouteOnPage[] {
  const agents = graph.nodes.filter((node) => node.kind === "agent" && node.config?.agent !== undefined);
  const nodesOf = (agentId: string) => agents.filter((node) => node.config!.agentId === agentId).map((node) => node.id);
  return agents.flatMap((node) => {
    const spec = node.config!.agent as { handoffs?: string[]; handoffPolicies?: Array<{ toAgentId: string; requireApproval?: boolean }> };
    const targets = [...new Set([...(spec.handoffs ?? []), ...(spec.handoffPolicies ?? []).map((policy) => policy.toAgentId)])];
    return targets.flatMap((target) => nodesOf(target).filter((id) => id !== node.id).map((to) => {
      const locked = spec.handoffPolicies?.find((policy) => policy.toAgentId === target)?.requireApproval === true;
      return { from: node.id, to, locked, locks: locked ? 1 : 0, delegations: 0 };
    }));
  }).sort((a, b) => `${a.from}>${a.to}`.localeCompare(`${b.from}>${b.to}`));
}

/** The delegations the server stored for a run, read raw from `?streamMode=events`: [edge id, task id] pairs. */
async function storedDelegations(dev: DevServer, runId: string): Promise<Array<{ edgeId: string; taskId: string }>> {
  const response = await fetch(`${dev.url}/studio/v1/runs/${encodeURIComponent(runId)}/stream?streamMode=events`, {
    headers: { authorization: `Bearer ${dev.token}`, "last-event-id": "0" }
  });
  const out: Array<{ edgeId: string; taskId: string }> = [];
  for (const block of (await response.text()).split("\n\n")) {
    if (/^event: (.*)$/m.exec(block)?.[1] !== "events") continue;
    const frame = JSON.parse(/^data: (.*)$/m.exec(block)![1]!) as { data: { kind: string; metadata?: { edgeId: string; taskId: string } } };
    if (frame.data.kind === "studio.handoff") out.push({ edgeId: frame.data.metadata!.edgeId, taskId: frame.data.metadata!.taskId });
  }
  return out;
}

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";

function expectClean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

async function axeSerious(page: Page): Promise<string[]> {
  // Settled: nothing but an endless pulse (a working card) is still animating.
  await page.waitForFunction(() => document.getAnimations()
    .every((animation) => animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity), undefined, { timeout: 5_000 });
  await page.evaluate(AXE);
  return page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
    const result = await axe.run(document, { resultTypes: ["violations"] });
    return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
      .map((item) => `${item.id}: ${item.nodes.map((node: { target: string[] }) => node.target.join(" ")).join(" | ")}`);
  });
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  for (let attempt = 0; attempt < 3 && await page.evaluate(() => document.documentElement.dataset.theme) !== theme; attempt += 1) {
    await page.locator(STUDIO_SELECTORS.themeToggle).click();
  }
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
}

/** Records, at every animation frame, each change of any route's delegation count. */
function recordCounts(page: Page): Promise<void> {
  return page.evaluate(() => {
    const samples: Array<Record<string, number>> = [];
    (window as unknown as { __handoffCounts: typeof samples }).__handoffCounts = samples;
    let last = "";
    const look = () => {
      const now: Record<string, number> = {};
      for (const route of document.querySelectorAll<SVGGElement>('[data-testid="handoff-route"]')) {
        now[route.dataset.routeId!] = Number(route.dataset.delegations);
      }
      const key = JSON.stringify(now);
      if (key !== last) { samples.push(now); last = key; }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
}

describe.each(e2eEngines())("Handoffs and teams in %s (built omega dev; function model: scripted (deterministic))", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`handoffs-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("fake-detector: the routes are drawn with no toggle; they equal the specs' routes exactly, locks on the approval ones", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.locator(STUDIO_SELECTORS.entryRow("handoffs")).click();
    const graph = await dev.api("/studio/v1/entries/handoffs/graph");
    const expected = declaredRoutes(graph);
    expect(expected.filter((route) => route.locked)).toHaveLength(2);
    await page.waitForFunction((count) => document.querySelectorAll('[data-testid="handoff-route"]').length === count, expected.length, { timeout: 10_000 });
    expect(await routesOnPage(page)).toEqual(expected);
    // No corner toggle and no `h` key: nothing on the canvas turns the routes off.
    expect(await page.locator(H.toggle).count()).toBe(0);
    await page.locator(STUDIO_SELECTORS.canvas).click({ position: { x: 6, y: 6 } });
    await page.keyboard.press("h");
    expect(await page.locator(H.route).count()).toBe(expected.length);
    // A route's card: the approval it needs and its purpose.
    await page.locator(H.handle("agent_3_writer", "agent_1_triage")).click();
    await page.waitForSelector(H.card);
    expect(await page.locator(H.card).textContent()).toContain("Writer → Triage");
    expect(await page.locator('[data-testid="handoff-approval"]').textContent()).toBe("Needed: a run waits for an approval before the target starts");
    expect(await page.locator('[data-testid="handoff-purpose"]').textContent()).toBe("Send the request back for another look");
    expect(await calmViolations(page)).toEqual([]);
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      expect(await axeSerious(page), `axe on the handoff overlay (${theme})`).toEqual([]);
    }
    expectClean(watched);
    await watched.context.close();
  }, 120_000);

  it("a run draws each delegation's route once, and every route's count equals the delegations the server stored along it", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(`${dev.url}/#/e/handoffs&t=${dev.token}`);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="handoff-route"]').length === 4);
    await recordCounts(page);
    await startRun(page, QUESTION);
    await waitForRunStatus(page, "succeeded", 60_000);
    const runId = runIdOf(page);
    const stored = await storedDelegations(dev, runId);
    expect(stored.map((item) => item.edgeId)).toEqual(["input-agent-1", "agent-1-agent-2", "agent-2-agent-3"]);
    const graph = await dev.api("/studio/v1/entries/handoffs/graph");
    const edge = new Map(graph.edges.map((item: { id: string; source: string; target: string }) => [item.id, item]));
    const along = (route: RouteOnPage) => stored.filter((item) => {
      const used = edge.get(item.edgeId) as { source: string; target: string } | undefined;
      return used?.source === route.from && used.target === route.to;
    }).length;
    await page.waitForFunction(() => [...document.querySelectorAll<SVGGElement>('[data-testid="handoff-route"]')]
      .filter((route) => route.dataset.delegations === "1").length === 2, undefined, { timeout: 15_000 });
    const after = await routesOnPage(page);
    expect(after.map((route) => [route.from, route.to, route.delegations])).toEqual(after.map((route) => [route.from, route.to, along(route)]));
    expect(after.filter((route) => route.delegations > 0).map((route) => [route.from, route.to])).toEqual([
      ["agent_1_triage", "agent_2_researcher"], ["agent_2_researcher", "agent_3_writer"]
    ]);
    // Watched at every animation frame: each route's count went 0 -> 1 at most once and never above 1.
    const samples = await page.evaluate(() => [...((window as unknown as { __handoffCounts?: Array<Record<string, number>> }).__handoffCounts ?? [])]);
    console.info(`[${engine}] route counts by change: ${JSON.stringify(samples)}`);
    for (const id of Object.keys(samples.at(-1) ?? {})) {
      const series = samples.map((sample) => sample[id] ?? 0);
      expect(Math.max(...series), id).toBeLessThanOrEqual(1);
      expect(series.filter((value, index) => index > 0 && value !== series[index - 1]).length, id).toBeLessThanOrEqual(1);
    }
    expect(samples.length).toBeGreaterThanOrEqual(3);
    // The route's card lists this run's delegation along it, once.
    await page.locator(H.handle("agent_2_researcher", "agent_3_writer")).click();
    await page.waitForSelector(H.card);
    expect(await page.locator('[data-testid="handoff-delegation"]').count()).toBe(1);
    // Opening the finished run again draws each delegation once (a replayed stream never doubles it).
    await page.reload();
    await page.waitForFunction(() => [...document.querySelectorAll<SVGGElement>('[data-testid="handoff-route"]')]
      .filter((route) => route.dataset.delegations === "1").length === 2, undefined, { timeout: 15_000 });
    expect((await routesOnPage(page)).map((route) => route.delegations)).toEqual(after.map((route) => route.delegations));
    expectClean(watched);
    // After the checks: WebKit reports the style element a screenshot adds as a CSP violation.
    await page.screenshot({ path: path.join(artifactsDir(), `handoffs-${engine}-run.png`), caret: "initial" });
    await watched.context.close();
  }, 120_000);

  it("a team renders one agent node per member, and an agent's About tab says its instructions, tools and handoffs", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    // The fixture's team.ts: defineTeam({ agents: [researcher, writer] }); handoffs.ts: [triage, researcher, writer].
    for (const [entry, members] of [["team", ["researcher", "writer"]], ["handoffs", ["triage", "researcher", "writer"]]] as const) {
      // The key goes in the first link only: the tab keeps it, and a later link is a change of the fragment alone.
      await page.goto(entry === "team" ? `${dev.url}/#/e/${entry}&t=${dev.token}` : `${dev.url}/#/e/${entry}`);
      await page.waitForSelector(H.agentNode);
      const ids = await page.locator(H.agentNode).evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.nodeId));
      expect(ids).toEqual(members.map((member, index) => `agent_${index + 1}_${member}`));
    }
    await page.locator(STUDIO_SELECTORS.node("agent_1_triage")).click();
    await page.waitForSelector('[data-testid="team-agent-about"]');
    expect(await page.locator('[data-testid="team-instructions"] dd').textContent()).toBe("Sort the request and pass it on.");
    expect(await page.locator('[data-testid="team-tools"] dd').textContent()).toBe("Every tool the app registers");
    expect(await page.locator('[data-testid="team-handoff"]').evaluateAll((items) => items.map((item) => [(item as HTMLElement).dataset.target,
      (item as HTMLElement).dataset.locked]))).toEqual([["researcher", "false"], ["writer", "true"]]);
    expect(await page.locator('[data-testid="team-handoff"][data-target="writer"]').textContent()).toBe("Writer · needs approval");
    await page.locator(STUDIO_SELECTORS.node("agent_3_writer")).click();
    await page.waitForSelector('[data-testid="team-agent-about"][data-agent-id="writer"]');
    expect(await page.locator('[data-testid="team-handoff"][data-target="auditor"]').textContent()).toBe("auditor · not in this graph");
    expect(await calmViolations(page)).toEqual([]);
    expect(await axeSerious(page)).toEqual([]);
    expectClean(watched);
    // After the checks: WebKit reports the style element a screenshot adds as a CSP violation.
    await page.screenshot({ path: path.join(artifactsDir(), `handoffs-${engine}-about.png`), caret: "initial" });
    await watched.context.close();
  }, 120_000);
});
