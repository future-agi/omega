// @vitest-environment jsdom
// R8-1: Same thread only keeps the left side in the link (cmp=<run>,<checkpoint>,, with the right parts empty) while
// the right side is cleared, and a reload of that link reopens the left side.
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const runs = [
  { id: "run-c", threadId: "two", createdAt: "2026-11-16T00:09:00Z" },
  { id: "run-b", threadId: "one", createdAt: "2026-11-16T00:05:00Z" },
  { id: "run-a", threadId: "one", createdAt: "2026-11-16T00:01:00Z" }
];
const checkpoint = async (runId: string, id: string): Promise<StudioCheckpointState> => ({ runId, threadId: null, checkpoint: {
  id, superstep: id.endsWith("2") ? 1 : 0, createdAt: "2026-11-16T00:00:00Z", state: { input: id }, phase: "after_superstep",
  completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
const linked = "#/e/entry?run=run-a&cmp=run-a%2Ca2%2Crun-c%2Cc2";
const leftOnly = "#/e/entry?run=run-a&cmp=run-a%2Ca2%2C%2C";
let host: HTMLDivElement, root: Root;
const control = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const select = (id: string) => control<HTMLSelectElement>(id)!;
const api = {
  checkpoint,
  checkpoints: async (runId: string) => ({ items: await Promise.all([1, 2].map((n) => checkpoint(runId, `${runId.at(-1)}${n}`))) }),
  getRun: async () => undefined,
  listRuns: async () => ({ runs, nextOffset: null })
};
const mount = async () => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="run-a" threadId="one" run={undefined} focus={undefined} />));
};
const unmount = async () => { await act(async () => root.unmount()); host.remove(); };

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", linked);
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  await mount();
});
afterEach(async () => { await unmount(); vi.unstubAllGlobals(); });

it("keeps the left run and checkpoint in cmp= when Same thread only clears the right side", async () => {
  expect(select("compare-right-run").value).toBe("run-c");
  await act(async () => { control("compare-same-thread")!.click(); });
  expect(select("compare-right-run").value).toBe("");
  expect(window.location.hash).toBe(leftOnly);
  expect(new URLSearchParams(window.location.hash.split("?")[1]).get("cmp")).toBe("run-a,a2,,");
});

it("reopens the left side with an empty right picker on a reload of the left-only link", async () => {
  await act(async () => { control("compare-same-thread")!.click(); });
  expect(window.location.hash).toBe(leftOnly);
  await unmount();
  window.history.replaceState(null, "", leftOnly);
  await mount();
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  expect(select("compare-left-run").value).toBe("run-a");
  expect(select("compare-left-checkpoint").value).toBe("a2");
  expect(control("compare-left-writer")).not.toBeNull();
  expect(select("compare-right-run").value).toBe("");
  expect(window.location.hash).toBe(leftOnly);
  const comparison = host.querySelector('section[aria-label="Comparison"]')!;
  expect(comparison.textContent).not.toContain("Reading the right checkpoint");
  expect(control("compare-right-unpicked")?.textContent).toBe("Choose a run for the right side.");
});

it("keeps cmp= in the link while a left pick under Same thread only resolves its checkpoint", async () => {
  await act(async () => { control("compare-same-thread")!.click(); });
  expect(window.location.hash).toBe(leftOnly);
  const replace = vi.spyOn(window.history, "replaceState");
  const left = select("compare-left-run");
  await act(async () => { left.value = "run-b"; left.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(select("compare-left-checkpoint").value).toBe("b2");
  expect(window.location.hash).toBe("#/e/entry?run=run-a&cmp=run-b%2Cb2%2C%2C");
  expect(replace.mock.calls.map(([, , url]) => String(url)).every((url) => url.includes("cmp="))).toBe(true);
});

it("restores the exact cross-thread pair in the link after removing the filter", async () => {
  await act(async () => { control("compare-same-thread")!.click(); });
  await act(async () => { control("compare-same-thread")!.click(); });
  expect(select("compare-right-run").value).toBe("run-c");
  expect(select("compare-right-checkpoint").value).toBe("c2");
  expect(window.location.hash).toBe(linked);
});
