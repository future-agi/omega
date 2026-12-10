// @vitest-environment jsdom
// Thread state history marks the saved point the map shows (the route's run and step) and brings it into view; opening
// another point moves the mark to it. With History open beside the map from 1280 px, the story gives way, so the map
// keeps a usable width instead of being squeezed to a strip between the story and the history.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioHistoryPage, StudioRunView } from "@omega/studio-protocol/client";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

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
    state: { input: { topic: runId === "run-a" ? "refunds" : "shipping" } }, completedNodeIds: completed, scheduledNodeIds: next, nextNodeIds: next, matchedEdgeIds: []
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
const scrolled = vi.fn();
beforeEach(() => {
  scrolled.mockClear();
  Element.prototype.scrollIntoView = function (this: Element, options?: boolean | ScrollIntoViewOptions) { scrolled(this, options); };
  h.api = { threadHistory: async () => page, getRun: async (runId: string) => viewOf(runId), getThread: async () => ({ id: "thread-one", runs: [] }) };
  window.location.hash = "#/t/thread-one?run=run-a&step=2";
  container = document.createElement("div"); document.body.append(container);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); });

async function settle() { for (let pass = 0; pass < 10; pass++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
const card = (name: string) => [...container!.querySelectorAll<HTMLElement>('[data-testid="thread-history-checkpoint"]')]
  .find((details) => details.querySelector("summary")?.textContent?.includes(name) === true && details.closest("section")?.getAttribute("aria-label")?.startsWith("Turn 1") === true)!;
const marked = () => [...container!.querySelectorAll<HTMLElement>('[data-testid="thread-history-checkpoint"]')].filter((details) => details.closest('[aria-current="step"]') !== null);

describe("the saved point the map shows", () => {
  it("is marked in the list, says it is on the map, and is brought into view", async () => {
    root = createRoot(container!);
    act(() => root!.render(<ThreadHistoryDrawer close={() => undefined} entryId="nested" runId="run-a" run={viewOf("run-a") as never} threadId="thread-one" focus={undefined} />));
    await settle();
    const research = card("After Research");
    expect(marked(), "one saved point is marked").toEqual([research]);
    const group = research.closest<HTMLElement>('[role="group"]')!;
    expect(group.getAttribute("aria-current")).toBe("step");
    expect(research.querySelector("summary")!.textContent).toContain("On the map");
    expect(container!.textContent!.match(/On the map/g)).toHaveLength(1);
    expect(scrolled.mock.calls.some(([element, options]) => element === research.querySelector("summary") && (options as ScrollIntoViewOptions | undefined)?.block === "nearest"),
      "the marked point is scrolled into view, only as far as needed").toBe(true);
  });

  it("moves the mark to a point when it is opened", async () => {
    root = createRoot(container!);
    act(() => root!.render(<ThreadHistoryDrawer close={() => undefined} entryId="nested" runId="run-a" run={viewOf("run-a") as never} threadId="thread-one" focus={undefined} />));
    await settle();
    const input = card("After Input");
    act(() => { (input as HTMLDetailsElement).open = true; input.dispatchEvent(new Event("toggle")); });
    await settle();
    expect(window.location.hash).toContain("step=1");
    // The page renders the history again when the map moves.
    act(() => root!.render(<ThreadHistoryDrawer close={() => undefined} entryId="nested" runId="run-a" run={viewOf("run-a") as never} threadId="thread-one" focus={undefined} />));
    expect(marked()).toEqual([input]);
  });
});

describe("History beside the map from 1280 px", () => {
  const css = readFileSync(`${process.cwd()}/src/threads/threads.css`, "utf8").replace(/\s+/g, " ");
  it("lets the story give way so the map keeps its width", () => {
    const wide = css.slice(css.indexOf("@media (min-width: 1280px)"));
    // The map pane with the history grows ahead of the story (flex 48 against the story's 52 otherwise), short of
    // squeezing the conversation to its 480 px floor.
    expect(wide).toMatch(/\.map-pane:has\(> \.thread-history-dock\) \{[^}]*flex-grow: 64/);
  });
});
