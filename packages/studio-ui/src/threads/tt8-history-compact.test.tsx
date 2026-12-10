// @vitest-environment jsdom
// Thread state history is a compact list beside the conversation: each saved point is one line (its step, its turn's
// input and its time) that opens (click or Enter) to its details and its actions, inside the point's own card. The turn,
// the time and a "Details" cue are not said again on every line; the comparison hint is a quiet line, not a heading. A
// long value in the history (the fork's edited field) reads at the column's width, its before and after stacked, and a
// very long one is folded behind Show all. With History open from 1280 px the conversation keeps more of its width.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioHistoryPage, StudioRunView } from "@omega/studio-protocol/client";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";
import { FieldDiff } from "../compare/FieldDiff.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const h = vi.hoisted(() => {
  const state = { api: {} as Record<string, unknown> };
  return Object.assign(state, { value: { connection: { call: (work: (api: unknown) => unknown) => work(state.api) }, epoch: 1, gate: { kind: "ready" } } });
});
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => h.value, useLive: () => true }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread-one": { lastRunId: "run-b", lastRunStatus: "running" } }, runs: {} } }) }));

function saved(id: string, runId: string, minute: number, superstep: number, completed: string[], next: string[], phase = "after_superstep"): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), superstep, phase,
    state: { input: { topic: runId === "run-a" ? "alpha" : "beta", depth: runId === "run-a" ? 2 : 3 } },
    completedNodeIds: completed, scheduledNodeIds: next, nextNodeIds: next, matchedEdgeIds: []
  } } as StudioCheckpointState;
}
const turn = (runId: string, start: number) => [
  saved(`${runId}-done`, runId, start + 4, 2, ["input", "research", "final"], [], "finished"),
  saved(`${runId}-final`, runId, start + 3, 2, ["input", "research", "final"], []),
  saved(`${runId}-research`, runId, start + 2, 1, ["input", "research"], ["final"]),
  saved(`${runId}-input`, runId, start + 1, 0, ["input"], ["research"])
];
const page: StudioHistoryPage = { order: "newest_first", before: null, items: [...turn("run-b", 10), ...turn("run-a", 0)] };
const viewOf = (runId: string) => ({ id: runId, runId, checkpoints: page.items.filter((item) => item.runId === runId).map((item) => item.checkpoint).reverse() }) as unknown as StudioRunView;

let root: Root | undefined, container: HTMLElement | undefined;
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined;
  h.api = { threadHistory: async () => page, getRun: async (runId: string) => viewOf(runId), getThread: async () => ({ id: "thread-one", runs: [] }) };
  window.location.hash = "#/t/thread-one?run=run-b";
  container = document.createElement("div"); document.body.append(container);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); });

async function settle() { for (let pass = 0; pass < 10; pass++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function open() {
  root = createRoot(container!);
  act(() => root!.render(<ThreadHistoryDrawer close={() => undefined} entryId="nested" runId="run-b" run={viewOf("run-b") as never} threadId="thread-one" focus={undefined} />));
  await settle();
}
const cards = () => [...container!.querySelectorAll<HTMLDetailsElement>('[data-testid="thread-history-checkpoint"]')];
const line = (card: HTMLElement) => card.querySelector("summary")!;
const css = (path: string) => readFileSync(`${process.cwd()}/${path}`, "utf8").replace(/\s+/g, " ");

describe("a compact saved-point list", () => {
  it("names each saved point in one line: its step, its turn's input and its time", async () => {
    await open();
    expect(cards()).toHaveLength(8);
    for (const card of cards()) {
      const summary = line(card);
      expect(summary.querySelector("br"), "one line, not three").toBeNull();
      expect(summary.textContent).toMatch(/^(Step \d of 3 · After (Input|Research|Final)|Finished) · topic = (alpha|beta), depth = [23] · \d{1,2}:\d{2}\s?[AP]M( · On the map)?$/);
      expect(summary.querySelector("time")?.getAttribute("title"), "the exact time on hover").toBeTruthy();
      // The turn is the group's heading; it, a Details cue and the next step are not said again on every line.
      expect(summary.textContent).not.toMatch(/Turn \d|Details|Next/);
    }
  });

  it("shows a line's whole text on hover, and its step and input take the room before the time", async () => {
    await open();
    act(() => cards()[1]!.querySelector<HTMLButtonElement>('[data-testid="thread-history-compare"]')!.click());
    for (const card of cards()) {
      const summary = line(card);
      expect(summary.getAttribute("title"), "the whole line, input and all, on hover").toBe(summary.textContent);
      expect(summary.getAttribute("title")).toMatch(/topic = (alpha|beta), depth = [23]/);
    }
    expect(line(cards()[1]!).getAttribute("title")).toMatch(/ · Picked$/);
    const sheet = css("src/threads/threads.css");
    expect(sheet, "the step and input shrink to an ellipsis").toMatch(/\.history-point-title \{[^}]*min-width: 0;[^}]*text-overflow: ellipsis/);
    expect(sheet, "the time keeps its own width and does not take the title's").toMatch(/\.history-point-mark, \.history-point-time \{[^}]*flex: none/);
  });

  it("keeps each point's actions inside its card, shown when the point is opened", async () => {
    await open();
    for (const card of cards()) {
      const body = card.querySelector<HTMLElement>(":scope > :not(summary)")!;
      expect(body, "the point opens to its details").not.toBeNull();
      expect(card.querySelector('[data-testid="thread-history-compare"]'), "Compare is in the point's card").not.toBeNull();
      expect(line(card).querySelector("button"), "no control inside the line itself").toBeNull();
      const reason = card.querySelector('[data-testid="thread-history-edit-state"], [data-testid="thread-history-edit-reason"]');
      expect(reason, "Edit state, or why it is unavailable, is in the point's card").not.toBeNull();
    }
    const outside = [...container!.querySelectorAll('[data-testid="thread-history-compare"]')].filter((button) => button.closest("details") === null);
    expect(outside, "no action sits outside its point's card").toEqual([]);
  });

  it("says how to compare in a quiet line, and a picked point says so on its line", async () => {
    await open();
    const status = container!.querySelector<HTMLElement>('[data-testid="history-compare-status"]')!;
    expect(status.className, "a quiet line, not a heading").toContain("receipt-who");
    expect(status.textContent).toMatch(/^Pick 2 saved points to compare/);
    const [first, second] = [cards()[1]!, cards()[5]!];
    act(() => first.querySelector<HTMLButtonElement>('[data-testid="thread-history-compare"]')!.click());
    expect(line(first).textContent).toContain("Picked");
    expect(line(second).textContent).not.toContain("Picked");
    act(() => second.querySelector<HTMLButtonElement>('[data-testid="thread-history-compare"]')!.click());
    await settle();
    expect(status.textContent).toBe("2 of 2 picked");
    expect(container!.querySelector('[data-testid="history-compare-from"]'), "the two picked points are compared").not.toBeNull();
  });

  it("lets the conversation keep more of its width when History opens beside the map", () => {
    const wide = css("src/threads/threads.css").slice(css("src/threads/threads.css").indexOf("@media (min-width: 1280px)"));
    const grow = Number(/\.map-pane:has\(> \.thread-history-dock\) \{[^}]*flex-grow: (\d+)/.exec(wide)?.[1]);
    expect(grow, "the map pane grows less, so the story is not squeezed to its 480 px floor").toBeLessThanOrEqual(64);
    expect(grow).toBeGreaterThan(48);
  });
});

describe("a long value in the history column", () => {
  const long = Array.from({ length: 80 }, (_, index) => `word${index}`).join(" ");

  it("stacks a field's before and after at the history's width instead of two narrow columns", () => {
    expect(css("src/threads/threads.css")).toMatch(/\.thread-history-dock \.field-diff-values[^{]*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
    expect(css("src/threads/threads.css")).toMatch(/\.thread-history-dock \.readable-state-fields[^{]*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  });

  it("folds a very long value behind Show all, and Show all shows it whole", () => {
    expect(long.length).toBeGreaterThan(400);
    const host = document.createElement("div"); document.body.append(host);
    const shown = createRoot(host);
    act(() => shown.render(<FieldDiff before={{ name: "short" }} after={{ name: long }} testPrefix="edited" />));
    const after = host.querySelector<HTMLElement>('[data-testid="edited-after"]')!;
    expect(after.textContent, "the whole value is there to copy and search").toBe(long);
    expect(after.getAttribute("data-folded")).toBe("true");
    const more = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Show all")!;
    expect(more, "a Show all control").toBeDefined();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-testid="edited-before"]')!.getAttribute("data-folded"), "a short value is not folded").toBeNull();
    act(() => more.click());
    expect(after.getAttribute("data-folded")).toBeNull();
    expect(more.textContent).toBe("Show less");
    expect(css("src/compare/compare.css")).toMatch(/\.field-diff-value\[data-folded="true"\][^{]*\{[^}]*max-height:[^}]*overflow: hidden/);
    act(() => shown.unmount()); host.remove();
  });

  it("does not let a saved point wrap its words anywhere, which narrows a value to a word a line", async () => {
    await open();
    for (const card of cards()) expect(card.closest<HTMLElement>('[role="group"]')!.getAttribute("style") ?? "").not.toContain("anywhere");
  });
});
