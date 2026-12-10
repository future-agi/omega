// @vitest-environment jsdom
// On a phone, opening a saved point of an older turn keeps the history where it was: the page keeps the history on its
// run (DrawerFollow) before the address moves the map to the point's turn, so the history is not opened afresh at its
// top with the point closed. Each saved point names its step as the map does: "Step 2 of 3 · After Research".
import { act, useState, type ReactElement } from "react";
import { DrawerFollow } from "../app/drawer-follow.js";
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
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined;
  h.api = { threadHistory: async () => page, getRun: async (runId: string) => viewOf(runId), getThread: async () => ({ id: "thread-one", runs: [] }) };
  window.location.hash = "#/t/thread-one?run=run-b";
  container = document.createElement("div"); document.body.append(container);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); });

async function settle() { for (let pass = 0; pass < 10; pass++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
const summary = (turnTitle: string, name: string) => [...[...container!.querySelectorAll<HTMLElement>("section")]
  .find((section) => section.getAttribute("aria-label")?.startsWith(turnTitle) === true)!
  .querySelectorAll("summary")].find((item) => item.textContent?.includes(name) === true)!;

describe("saved points on a phone", () => {
  it("names each point's step as the map does", async () => {
    root = createRoot(container!);
    act(() => root!.render(<ThreadHistoryDrawer close={() => undefined} entryId="nested" runId="run-b" run={viewOf("run-b") as never} threadId="thread-one" focus={undefined} />));
    await settle();
    expect(summary("Turn 1", "After Research").textContent).toMatch(/^Step 2 of 3 · After Research · topic = refunds/);
    expect(summary("Turn 1", "After Input").textContent).toMatch(/^Step 1 of 3 · After Input/);
    expect(summary("Turn 2", "After Final").textContent).toMatch(/^Step 3 of 3 · After Final/);
    expect(summary("Turn 2", "Finished").textContent).toMatch(/^Finished/);
  });

  it("keeps the history on its run before the map moves to an older turn's point", async () => {
    const seen: { stays: string | undefined; hash: string }[] = [];
    function Host(): ReactElement {
      const [stays, setStays] = useState<string>();
      seen.push({ stays, hash: window.location.hash });
      return <DrawerFollow.Provider value={setStays}>
        <ThreadHistoryDrawer close={() => undefined} entryId="nested" runId="run-b" run={viewOf("run-b") as never} threadId="thread-one" focus={undefined} />
      </DrawerFollow.Provider>;
    }
    root = createRoot(container!);
    act(() => root!.render(<Host />));
    await settle();
    const research = summary("Turn 1", "After Research").parentElement as HTMLDetailsElement;
    act(() => { research.open = true; research.dispatchEvent(new Event("toggle")); });
    await settle();
    expect(window.location.hash).toContain("run=run-a");
    expect(seen.some((render) => render.stays === "run-a" && !render.hash.includes("run=run-a")),
      "the page holds the history on its run before the address changes").toBe(true);
  });
});
