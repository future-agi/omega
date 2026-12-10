// @vitest-environment jsdom
// Round-8 review (R8-2, same-pair notice, threadless runs): a run with no chat compares its latest checkpoint with the one
// before it; a picked identical pair keeps its notice after the page follows the drawer's own link; and the drawer only
// says there is no earlier run once the run list was read.
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const run = (id: string, threadId: string, minute: number) => ({ id, threadId, status: "succeeded", createdAt: `2026-11-16T10:0${minute}:00Z` });
// Newest first, as the server lists them.
const runs = [{ id: "run-x", threadId: null, status: "succeeded", createdAt: "2026-11-16T10:08:00Z" }, run("run-c", "two", 9), run("run-b", "one", 5), run("run-a", "one", 0)];
const state = (runId: string, id: string, superstep: number, minute: number): StudioCheckpointState => ({ runId, threadId: null, checkpoint: {
  id, superstep, createdAt: `2026-11-16T10:0${minute}:${String(superstep * 10).padStart(2, "0")}Z`, state: { input: `${runId} input`, step: id },
  phase: "after_superstep", completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
const saved: Record<string, StudioCheckpointState[]> = {
  "run-a": [state("run-a", "a1", 0, 0), state("run-a", "a2", 1, 0)],
  "run-b": [state("run-b", "b1", 0, 5), state("run-b", "b2", 1, 5)],
  "run-c": [state("run-c", "c1", 0, 9)],
  "run-x": [state("run-x", "x1", 0, 8), state("run-x", "x2", 1, 8), state("run-x", "x3", 2, 8)]
};
let listRuns: () => Promise<unknown>;
let host: HTMLDivElement, root: Root;
const control = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const select = (id: string) => control<HTMLSelectElement>(id)!;

beforeEach(() => {
  listRuns = async () => ({ runs, nextOffset: null });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  const api = {
    checkpoint: async (runId: string, id: string) => saved[runId]!.find((item) => item.checkpoint.id === id)!,
    checkpoints: async (runId: string) => ({ items: [...(saved[runId] ?? [])].reverse() }),
    getRun: async () => undefined,
    listRuns: () => listRuns(),
    listThreads: async () => ({ threads: [] })
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const view = (runId: string, threadId: string | undefined) =>
  <Drawer close={() => undefined} entryId="entry" runId={runId} threadId={threadId} run={undefined} focus={undefined} />;
async function open(runId: string, threadId: string | undefined = "one") {
  window.history.replaceState(null, "", `#/e/entry?run=${runId}`);
  await act(async () => root.render(view(runId, threadId)));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

it("compares a run with no chat against its own checkpoint before the latest", async () => {
  await open("run-x", undefined);
  expect(select("compare-left-run").value).toBe("run-x");
  expect(select("compare-left-checkpoint").value).toBe("x3");
  expect(select("compare-right-run").value).toBe("run-x");
  expect(select("compare-right-checkpoint").value).toBe("x2");
  expect(host.textContent).not.toContain("No earlier run on this chat");
  expect(host.textContent).not.toContain("These are the same checkpoint");
});

it("keeps the same-checkpoint notice after the page follows the link the drawer wrote", async () => {
  await open("run-b");
  const right = select("compare-right-run");
  await act(async () => { right.value = "run-b"; right.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(window.location.hash).toBe("#/e/entry?run=run-b&cmp=run-b%2Cb2%2Crun-b%2Cb2");
  // The router re-renders the page on the drawer's own popstate: the drawer reads its pair back as the route's.
  await act(async () => root.render(view("run-b", "one")));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(control("compare-same")?.textContent).toBe("These are the same checkpoint.");
  expect(control("checkpoint-compare-row")).toBeNull();
});

it("does not say there is no earlier run while the run list could not be read", async () => {
  listRuns = async () => { throw new Error("The server answered 500."); };
  await open("run-b");
  expect(host.textContent).not.toContain("No earlier run on this chat");
  expect(control("compare-right-none")).toBeNull();
});
