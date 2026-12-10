// @vitest-environment jsdom
// History closed another way than its own Close (the Map/Timing/History switch or Escape unmount it) drops Compare's
// picks too: opening History again later, even on another run, starts with none.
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
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread-one": { lastRunId: "run-b", lastRunStatus: "running",
  runs: [{ id: "run-a", status: "succeeded" }, { id: "run-b", status: "succeeded" }] } }, runs: {} } }) }));

function saved(id: string, runId: string, minute: number, superstep: number, completed: string[], next: string[], state: Record<string, unknown>, phase = "after_superstep"): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), superstep, phase,
    state, completedNodeIds: completed, scheduledNodeIds: next, nextNodeIds: next, matchedEdgeIds: []
  } } as StudioCheckpointState;
}
const turn = (runId: string, start: number, content: string) => [
  saved(`${runId}-final`, runId, start + 3, 2, ["input", "research", "final"], [], { input: { topic: "refunds" }, content }),
  saved(`${runId}-research`, runId, start + 2, 1, ["input", "research"], ["final"], { input: { topic: "refunds" }, content }),
  saved(`${runId}-input`, runId, start + 1, 0, ["input"], ["research"], { input: { topic: "refunds" } })
];
const page: StudioHistoryPage = { order: "newest_first", before: null, items: [...turn("run-b", 10, "EDITED"), ...turn("run-a", 0, "first")] };
const viewOf = (runId: string) => ({ id: runId, runId, checkpoints: page.items.filter((item) => item.runId === runId).map((item) => item.checkpoint).reverse() }) as unknown as StudioRunView;

let root: Root | undefined, container: HTMLElement | undefined;
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined;
  h.api = { threadHistory: async () => page, getRun: async (runId: string) => viewOf(runId), getThread: async () => ({ id: "thread-one", runs: [] }), entryGraph: async () => ({ nodes: [] }) };
  window.location.hash = "#/t/thread-one?run=run-a&step=2";
  container = document.createElement("div"); document.body.append(container);
});
afterEach(() => { act(() => { container?.querySelector<HTMLButtonElement>('[data-testid="thread-history-close"]')?.click(); root?.unmount(); }); root = undefined; container?.remove(); });

async function settle() { for (let pass = 0; pass < 10; pass++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
const runOfHash = () => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("run");
// The drawer as a host that follows the page's run shows it: opened afresh for each run the map shows.
function show() {
  const runId = runOfHash() ?? undefined;
  act(() => root!.render(<ThreadHistoryDrawer key={runId} close={() => undefined} entryId="nested" runId={runId} run={viewOf(runId!) as never} threadId="thread-one" focus={undefined} />));
}
// The newest turn (the fork, run-b) is the first group; the original (run-a) the second.
const card = (runId: "run-a" | "run-b", name: string) => [...container!.querySelectorAll<HTMLElement>("section.history-turn")[runId === "run-b" ? 0 : 1]!
  .querySelectorAll<HTMLElement>('[data-testid="thread-history-checkpoint"]')].find((details) => details.querySelector("summary")?.textContent?.includes(name) === true)!;
const status = () => container!.querySelector('[data-testid="history-compare-status"]')!.textContent;
async function open(details: HTMLElement) {
  act(() => { (details as HTMLDetailsElement).open = true; details.dispatchEvent(new Event("toggle")); });
  await settle();
}
const pick = (details: HTMLElement) => act(() => { details.querySelector<HTMLButtonElement>('[data-testid="thread-history-compare"]')!.click(); });

describe("History closed by the host", () => {
  it("drops the picks when the host unmounts it on the same run", async () => {
    root = createRoot(container!); show(); await settle();
    pick(card("run-a", "After Research"));
    expect(status()).toBe("1 of 2 picked");
    act(() => root!.unmount());
    window.location.hash = "#/t/thread-one?run=run-b";
    root = createRoot(container!); show(); await settle();
    expect(status(), "History opened again later, on another run, starts with no picks").toContain("Pick 2 saved points");
  });
});
