// Lane U3's e2e helpers (STUDIO-10X §14.2: each lane's specs are its own files). They read the map as a person sees
// it (cards, edges, pills, the scale it is drawn at, targets, sideways scroll), drive a run through the API and the
// page's own keys, and save evidence screenshots at 1440 and 390, light and dark, under `.omega/studio-10x/s1-u3/`.
// Nothing here changes the page, and nothing depends on which lane's layout holds the map (run bar or story).

import { mkdirSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Locator, Page } from "playwright";
import { REPO, type DevServer, type EngineName } from "./harness.js";

export const EVIDENCE = process.env.STUDIO_U3_EVIDENCE ?? path.join(REPO, ".omega", "studio-10x", "s1-u3");

export interface MapCard {
  readonly id: string;
  readonly status: string;
  readonly dimmed: boolean;
  readonly name: string;
  readonly kind: string;
  readonly line2: string | null;
  readonly line2Title: string | null;
  /** Whether CSS cuts line 2 (its text runs past its box). */
  readonly line2Cut: boolean;
  readonly nameTitle: string | null;
  readonly nameCut: boolean;
  /** What a screen reader hears for the card (its flow node's aria-label). */
  readonly aria: string | null;
  readonly word: string | null;
  readonly time: string | null;
  readonly wait: string | null;
  readonly error: string | null;
  readonly marks: readonly string[];
  readonly text: string;
}

export interface MapEdge {
  readonly id: string;
  readonly taken: boolean;
  readonly running: boolean;
  readonly dimmed: boolean;
  readonly width: number;
  readonly dash: string;
  readonly animation: string;
  readonly drawn: boolean;
}

/** Every card on the map, by node id. */
export function mapCards(page: Page): Promise<Record<string, MapCard>> {
  return page.evaluate(() => {
    const text = (root: Element, id: string) => root.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
    const cut = (element: Element | null) => element !== null && (element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1);
    return Object.fromEntries([...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')].map((card) => [card.dataset.nodeId!, {
      id: card.dataset.nodeId!, status: card.dataset.status ?? "", dimmed: card.dataset.dimmed === "true",
      name: text(card, "node-name") ?? "", kind: text(card, "node-kind") ?? "", line2: text(card, "node-line2"),
      line2Title: card.querySelector('[data-testid="node-line2"]')?.getAttribute("title") ?? null,
      line2Cut: cut(card.querySelector('[data-testid="node-line2"]')),
      nameTitle: card.querySelector('[data-testid="node-name"]')?.getAttribute("title") ?? null,
      nameCut: cut(card.querySelector('[data-testid="node-name"]')),
      aria: card.closest(".react-flow__node")?.getAttribute("aria-label") ?? null,
      word: text(card, "node-status-word"), time: text(card, "node-time"), wait: text(card, "node-wait"), error: text(card, "node-error-line"),
      marks: [...card.querySelectorAll(".map-mark")].map((mark) => mark.textContent ?? ""), text: card.textContent ?? ""
    }]));
  });
}

/** Waits for a card's status; on a timeout the error says what the map showed instead (ids and states only). */
export async function waitCard(page: Page, nodeId: string, status: string, timeout = 30_000): Promise<void> {
  try {
    await page.waitForFunction(
      ([id, wanted]) => document.querySelector(`[data-testid="studio-node"][data-node-id="${id}"]`)?.getAttribute("data-status") === wanted,
      [nodeId, status] as const, { timeout });
  } catch (error) {
    const seen = await page.evaluate(() => `${location.hash} | ${[...document.querySelectorAll('[data-testid="studio-node"]')]
      .map((card) => `${card.getAttribute("data-node-id")}=${card.getAttribute("data-status")}`).join(",")} | run ${
      document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") ?? "-"}`);
    throw new Error(`${nodeId} never read ${status}: ${seen}`, { cause: error });
  }
}

/** Every edge on the map: what it says it is and how it is drawn. */
export function mapEdges(page: Page): Promise<MapEdge[]> {
  return page.evaluate(() => [...document.querySelectorAll<SVGPathElement>('[data-testid="studio-edge"]')].map((edge) => {
    const style = getComputedStyle(edge);
    return {
      id: edge.dataset.edgeId!, taken: edge.dataset.taken === "true", running: edge.dataset.running === "true", dimmed: edge.dataset.dimmed === "true",
      width: Number.parseFloat(style.strokeWidth), dash: style.strokeDasharray, animation: style.animationName,
      drawn: (edge.getAttribute("d") ?? "").length > 0 && edge.getTotalLength() > 0
    };
  }));
}

/**
 * Every edge on the map once all `count` of them are drawn (the graph's edge count). The flow library draws an edge
 * only after it has measured the cards at both ends, so on a page just opened a card can read its status a frame
 * before the edges into it exist (Firefox under load): a read of the edges waits for them, never for a status.
 */
export async function drawnEdges(page: Page, count: number, timeout = 10_000): Promise<MapEdge[]> {
  await page.waitForFunction((want) => {
    const edges = [...document.querySelectorAll<SVGPathElement>('[data-testid="studio-edge"]')];
    return edges.length === want && edges.every((edge) => (edge.getAttribute("d") ?? "").length > 0 && edge.getTotalLength() > 0);
  }, count, { timeout });
  return mapEdges(page);
}

/** The scale the map is drawn at (its viewport's zoom). */
export function mapZoom(page: Page): Promise<number> {
  return page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>(".react-flow__viewport");
    const match = /scale\(([\d.]+)\)/.exec(viewport?.style.transform ?? "");
    return match === null ? Number.NaN : Number(match[1]);
  });
}

/** Waits until the map has stopped moving (its viewport unchanged for 300 ms): it fits itself as cards grow. */
export async function mapSettled(page: Page): Promise<string> {
  let last = "";
  let since = Date.now();
  const until = Date.now() + 10_000;
  for (;;) {
    const now = await page.evaluate(() => document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform ?? "");
    if (now !== last) { last = now; since = Date.now(); }
    if (/scale\(/.test(now) && Date.now() - since >= 300) return now;
    if (Date.now() > until) throw new Error(`the map kept moving: ${now}`);
    await page.waitForTimeout(50);
  }
}

/** The smallest card name on screen, in screen pixels (its 13 px font size × the map's zoom; the floor keeps it ≥ 11). */
export function smallestCardText(page: Page): Promise<number> {
  return page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>(".react-flow__viewport");
    const zoom = Number(/scale\(([\d.]+)\)/.exec(viewport?.style.transform ?? "")?.[1] ?? Number.NaN);
    const sizes = [...document.querySelectorAll('[data-testid="studio-node"] [data-testid="node-name"]')]
      .filter((element) => element.childElementCount === 0 && (element.textContent ?? "").trim() !== "")
      .map((element) => Number.parseFloat(getComputedStyle(element).fontSize));
    return Math.min(...sizes) * zoom;
  });
}

/** Interactive things on the map smaller than 24 × 24 px (calm rule 10), as `name w×h`. */
export function smallMapTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('[data-testid="canvas"] button, [data-testid="canvas"] a, [data-testid="canvas"] [role="button"]')]
    .map((element) => ({ element, box: element.getBoundingClientRect() }))
    .filter(({ box }) => box.width > 0 && box.height > 0 && (box.width < 24 || box.height < 24))
    .map(({ element, box }) => `${element.getAttribute("data-testid") ?? element.tagName} ${box.width.toFixed(0)}×${box.height.toFixed(0)}`));
}

/**
 * Pans the map the way a reader does (the wheel over it: it pans, it never zooms) until `card` is inside the map pane,
 * so a card the pane cannot hold at the floor is reached by what a person does, not by the engine's own scrolling of a
 * clipped element (Chromium does that, WebKit does not).
 */
export async function panIntoView(page: Page, card: Locator): Promise<void> {
  const pane = page.locator(".react-flow__pane").first();
  for (let step = 0; step < 12; step += 1) {
    const [box, area] = await Promise.all([card.boundingBox(), pane.boundingBox()]);
    if (box === null || area === null) throw new Error("the card or the map pane has no box");
    const dy = box.y + box.height > area.y + area.height ? box.y + box.height - (area.y + area.height) + 24 : box.y < area.y ? box.y - area.y - 24 : 0;
    const dx = box.x + box.width > area.x + area.width ? box.x + box.width - (area.x + area.width) + 24 : box.x < area.x ? box.x - area.x - 24 : 0;
    if (dx === 0 && dy === 0) return;
    await page.mouse.move(area.x + area.width / 2, area.y + 10);
    await page.mouse.wheel(dx, dy);
    await page.waitForTimeout(120);
  }
  throw new Error("the map could not be panned to the card");
}

/** Cards whose box runs past the map pane's edges (they are there; the map pans to show them). */
export function cardsPastPane(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const pane = document.querySelector(".react-flow")!.getBoundingClientRect();
    return [...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')].filter((card) => {
      const box = card.getBoundingClientRect();
      return box.left < pane.left - 1 || box.right > pane.right + 1 || box.top < pane.top - 1 || box.bottom > pane.bottom + 1;
    }).map((card) => card.dataset.nodeId!);
  });
}

/** The pane edges the map marks as continuing (its soft fades). */
export function mapMoreSides(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="map-more"]')].map((cue) => cue.dataset.side!).sort());
}

/** Whether the page scrolls sideways (P10: measured, never hidden). */
export function sidewaysScroll(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

/** Opens the map where a layout keeps it behind a Map button (a narrow window, the story layout). */
export async function showMap(page: Page): Promise<void> {
  // The workspace may still be opening (the one build reads the agent before it draws its screen): decide once the
  // Map button or the map itself is on screen, never before either is.
  await page.waitForSelector('[data-testid="map-open"]:visible, [data-testid="studio-node"]:visible');
  const open = page.locator('[data-testid="map-open"]');
  if (await open.count() > 0 && await open.isVisible()) await open.click();
  await page.waitForSelector('[data-testid="studio-node"]');
}

/** Shows `hash` (`#/e/router?run=…`) in the open page, as a link or Back would. */
export async function go(page: Page, hash: string): Promise<void> {
  await page.evaluate((target) => { window.location.hash = target; }, hash);
}

/** POSTs a run and answers once it has started (`Prefer: respond-async`), not when it ends or waits. */
export async function startRun(dev: DevServer, route: string, body: unknown): Promise<string> {
  const response = await fetch(dev.url + route, {
    method: "POST", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json", prefer: "respond-async" }, body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { id: string }).id;
}

/** Polls the run through the API until it reaches `status`. */
export async function waitForRun(dev: DevServer, runId: string, status: string, timeout = 30_000): Promise<Record<string, any>> {
  const until = Date.now() + timeout;
  for (;;) {
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    if (run.status === status) return run;
    if (Date.now() > until) throw new Error(`run ${runId} is ${run.status}, not ${status}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Decides a pending interrupt of the run (the first one on `nodeId`, or the first of all). */
export async function decide(dev: DevServer, runId: string, decision: "approve" | "reject", nodeId?: string, reason?: string): Promise<void> {
  const until = Date.now() + 30_000;
  for (;;) {
    const listed = (await dev.api(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).interrupts as Array<{ id: string; nodeId: string }>;
    const item = listed.find((entry) => nodeId === undefined || entry.nodeId === nodeId);
    if (item !== undefined) {
      await dev.api(`/studio/v1/interrupts/${encodeURIComponent(item.id)}/resolve`, { decision, ...(reason === undefined ? {} : { reason }) });
      return;
    }
    if (Date.now() > until) throw new Error(`nothing waits on ${nodeId ?? "the run"}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Answers the run's pending wait (the first one on `nodeId`) with `answer`, as the decision card's form would. */
export async function answerWait(dev: DevServer, runId: string, nodeId: string, answer: unknown): Promise<void> {
  const until = Date.now() + 30_000;
  for (;;) {
    const listed = (await dev.api(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).interrupts as Array<{ id: string; nodeId: string }>;
    const item = listed.find((entry) => entry.nodeId === nodeId);
    if (item !== undefined) {
      await dev.api(`/studio/v1/interrupts/${encodeURIComponent(item.id)}/resolve`, { decision: "answer", answer });
      return;
    }
    if (Date.now() > until) throw new Error(`nothing waits on ${nodeId}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export type Theme = "light" | "dark";

/** The CSP reports a screenshot itself causes: WebKit's adds an inline style of Playwright's own, which the page refuses. */
const SHOT_STYLE = "style-src-elem inline";

/**
 * Saves the evidence shot `<engine>-<state>-<width>-<theme>.png` with the page in that theme. `violations` is the
 * context's CSP record: a report the screenshot itself raised (an inline style, while it is taken) is taken out of it
 * again, so every other report still fails the test.
 */
export async function shoot(page: Page, engine: EngineName, state: string, theme: Theme, violations?: string[]): Promise<string> {
  mkdirSync(EVIDENCE, { recursive: true });
  await page.emulateMedia({ colorScheme: theme });
  await page.waitForTimeout(150);
  const file = path.join(EVIDENCE, `${engine}-${state}-${page.viewportSize()?.width ?? 0}-${theme}.png`);
  const before = violations?.length ?? 0;
  // `caret: "initial"`: hiding the caret adds a style element of Playwright's own, which the page's CSP refuses.
  await page.screenshot({ path: file, caret: "initial" });
  await page.waitForTimeout(50);
  if (violations !== undefined) {
    const during = violations.splice(before);
    violations.push(...during.filter((item) => item !== SHOT_STYLE));
  }
  return file;
}

/** The evidence shots of one state: 1440 and 390, light and dark (the window comes back to 1440 × 900). */
export async function shootState(
  page: Page, engine: EngineName, state: string, ready: () => Promise<unknown> = async () => undefined, violations?: string[]
): Promise<void> {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.waitForTimeout(200);
    if (width === 390) await showMap(page);
    await ready();
    await mapSettled(page);
    for (const theme of ["light", "dark"] as const) await shoot(page, engine, state, theme, violations);
    if (width === 390) {
      const back = page.locator('[data-testid="view-story"]');
      if (await back.count() > 0) await back.click();
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** Whether `received` has each of `expected`'s keys at its value: a check whose failure carries no page text. */
export function matches(received: object | null | undefined, expected: Record<string, unknown>): boolean {
  return received !== null && received !== undefined && Object.entries(expected).every(([key, value]) => isDeepStrictEqual((received as Record<string, unknown>)[key], value));
}
