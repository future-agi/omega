// @vitest-environment jsdom
// S1: the drawer never opens on an identical pair. It opens on the turn's latest checkpoint against the latest checkpoint
// of the previous run on the same chat; with no earlier run the right side is empty and its picker has focus.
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
const runs = [run("run-c", "two", 9), run("run-b", "one", 5), run("run-a", "one", 0)];
const state = (runId: string, id: string, superstep: number, minute: number): StudioCheckpointState => ({ runId, threadId: null, checkpoint: {
  id, superstep, createdAt: `2026-11-16T10:0${minute}:${String(superstep * 10).padStart(2, "0")}Z`, state: { input: `${runId} input`, step: id },
  phase: "after_superstep", completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
const saved: Record<string, StudioCheckpointState[]> = {
  "run-a": [state("run-a", "a1", 0, 0), state("run-a", "a2", 1, 0)],
  "run-b": [state("run-b", "b1", 0, 5), state("run-b", "b2", 1, 5)],
  "run-c": [state("run-c", "c1", 0, 9)]
};
let host: HTMLDivElement, root: Root;
const control = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const select = (id: string) => control<HTMLSelectElement>(id)!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  const api = {
    checkpoint: async (runId: string, id: string) => saved[runId]!.find((item) => item.checkpoint.id === id)!,
    checkpoints: async (runId: string) => ({ items: [...(saved[runId] ?? [])].reverse() }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs, nextOffset: null }),
    listThreads: async () => ({ threads: [] })
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function open(runId: string) {
  window.history.replaceState(null, "", `#/e/entry?run=${runId}`);
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId={runId} threadId="one" run={undefined} focus={undefined} />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

it("opens on this turn's latest checkpoint against the previous run's latest checkpoint", async () => {
  await open("run-b");
  expect(select("compare-left-run").value).toBe("run-b");
  expect(select("compare-left-checkpoint").value).toBe("b2");
  expect(select("compare-right-run").value).toBe("run-a");
  expect(select("compare-right-checkpoint").value).toBe("a2");
  expect(host.querySelectorAll('[data-testid="checkpoint-compare-row"]').length).toBeGreaterThan(0);
  expect(host.textContent).not.toContain("These are the same checkpoint");
  expect(window.location.hash).toBe("#/e/entry?run=run-b&cmp=run-b%2Cb2%2Crun-a%2Ca2");
});

it("with no earlier run on the chat leaves the right side empty, says why and focuses its picker", async () => {
  await open("run-a");
  expect(select("compare-left-checkpoint").value).toBe("a2");
  expect(select("compare-right-run").value).toBe("");
  expect(select("compare-right-checkpoint").value).toBe("");
  const notice = host.querySelector('section[aria-label="Comparison"] [data-testid="compare-right-none"]');
  expect(notice?.textContent).toContain("No earlier run on this chat to compare with");
  expect(control("checkpoint-compare-row")).toBeNull();
  expect(document.activeElement).toBe(select("compare-right-run"));
  expect(window.location.hash).toBe("#/e/entry?run=run-a");
});

it("says a picked identical pair is the same checkpoint and shows no channel table", async () => {
  await open("run-b");
  const right = select("compare-right-run");
  await act(async () => { right.value = "run-b"; right.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(select("compare-right-checkpoint").value).toBe("b2");
  expect(control("compare-same")?.textContent).toBe("These are the same checkpoint.");
  expect(control("checkpoint-compare-row")).toBeNull();
  expect(control("compare-newer")).toBeNull();
});
