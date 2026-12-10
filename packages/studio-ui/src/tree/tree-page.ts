// Page objects for browser tests of the task tree screen: where its parts are and what its DOM says. They read
// the page; nothing here changes it, except the growth recorder, which only watches.

import type { Page } from "playwright";

export const TREE_SELECTORS = {
  view: '[data-testid="entry-view"][data-entry-kind="tree"]',
  canvas: '[data-testid="tree-canvas"]',
  node: '[data-testid="tree-node"]',
  nodeId: (id: string) => `[data-testid="tree-node"][data-tree-node-id="${id}"]`,
  scrubber: '[data-testid="event-scrubber"]',
  range: '[data-testid="event-range"]',
  meta: '[data-testid="event-meta"]',
  replay: '[data-testid="tree-replay"]',
  panel: '[data-testid="tree-panel"]',
  tab: (tab: string) => `[data-testid="tree-tabs"] [data-tab="${tab}"]`,
  attempt: '[data-testid="tree-attempt"]',
  evidenceText: '[data-testid="tree-evidence-text"]',
  evidenceVerdict: '[data-testid="tree-evidence-verdict"]'
} as const;

/** One task card as the DOM shows it. */
export interface TreeNodeOnPage {
  readonly id: string;
  readonly parentId: string | null;
  readonly status: string;
  readonly verdict: string | null;
  readonly attempts: number;
  readonly mark: string;
  readonly goal: string;
  readonly chip: string;
}

/** Every task card, in DOM order. */
export function treeOnPage(page: Page): Promise<TreeNodeOnPage[]> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="tree-node"]')].map((card) => ({
    id: card.dataset.treeNodeId!,
    parentId: card.dataset.parentId === "" ? null : card.dataset.parentId!,
    status: card.dataset.status!,
    verdict: card.dataset.verdict === "none" ? null : card.dataset.verdict!,
    attempts: Number(card.dataset.attempts),
    mark: card.dataset.mark ?? "",
    goal: card.querySelector(".tree-card-goal")?.textContent ?? "",
    chip: card.querySelector('[data-testid="verdict-chip"]')?.textContent ?? ""
  })));
}

/** The scrubber's position and count (0 and 0 before any event). */
export function scrubberOnPage(page: Page): Promise<{ readonly position: number; readonly count: number; readonly meta: string }> {
  return page.evaluate(() => {
    const strip = document.querySelector<HTMLElement>('[data-testid="event-scrubber"]');
    return {
      position: Number(strip?.dataset.position ?? 0), count: Number(strip?.dataset.count ?? 0),
      meta: document.querySelector('[data-testid="event-meta"]')?.textContent ?? ""
    };
  });
}

/** One animation frame's reading: how many task cards were drawn and the run's status. */
export interface GrowthSample { readonly frame: number; readonly count: number; readonly status: string }

/** Starts recording, at every animation frame, each change of the card count or the run status. */
export function recordTreeGrowth(page: Page): Promise<void> {
  return page.evaluate(() => {
    const samples: Array<{ frame: number; count: number; status: string }> = [];
    (window as unknown as { __treeGrowth: typeof samples }).__treeGrowth = samples;
    let frame = 0;
    const look = () => {
      frame += 1;
      const count = document.querySelectorAll('[data-testid="tree-node"]').length;
      const status = document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") ?? "";
      const last = samples.at(-1);
      if (last === undefined || last.count !== count || last.status !== status) samples.push({ frame, count, status });
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
}

export function treeGrowth(page: Page): Promise<GrowthSample[]> {
  return page.evaluate(() => [...((window as unknown as { __treeGrowth?: GrowthSample[] }).__treeGrowth ?? [])]);
}
