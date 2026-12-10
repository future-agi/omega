// @vitest-environment jsdom
// S4: Same thread only keeps the left side and names the right pick it cleared, in the drawer's live status region.
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const runs = [{ id: "run-c", threadId: "two" }, { id: "run-b", threadId: "one" }, { id: "run-a", threadId: "one" }];
const checkpoint = async (runId: string, id: string): Promise<StudioCheckpointState> => ({ runId, threadId: null, checkpoint: {
  id, superstep: id.endsWith("2") ? 1 : 0, createdAt: "2026-11-16T00:00:00Z", state: { input: id }, phase: "after_superstep",
  completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
let host: HTMLDivElement, root: Root;
const control = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const select = (id: string) => control<HTMLSelectElement>(id)!;
const toggle = () => act(async () => { control("compare-same-thread")!.click(); });
const status = () => host.querySelector('[role="dialog"] [role="status"][data-testid="compare-filter-status"]');

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "#/e/entry?run=run-a&cmp=run-a%2Ca2%2Crun-c%2Cc2");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const api = {
    checkpoint,
    checkpoints: async (runId: string) => ({ items: await Promise.all([1, 2].map((n) => checkpoint(runId, `${runId.at(-1)}${n}`))) }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs })
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="run-a" threadId="one" run={undefined} focus={undefined} />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("names the cleared right run in the live status region and keeps the left side", async () => {
  const label = select("compare-right-run").selectedOptions[0]!.text;
  expect(status()).not.toBeNull();
  expect(status()?.textContent).toBe("");

  await toggle();
  expect(status()?.textContent).toBe(`Right side cleared: ${label} is on another chat.`);
  expect(select("compare-right-run").value).toBe("");
  expect(select("compare-left-run").value).toBe("run-a");
  expect(select("compare-left-checkpoint").value).toBe("a2");
  expect(control("compare-left-writer")).not.toBeNull();

  const right = select("compare-right-run");
  await act(async () => { right.value = "run-b"; right.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(status()?.textContent).toBe("");
});

it("says nothing when the right pick is on the left run's chat", async () => {
  const right = select("compare-right-run");
  await act(async () => { right.value = "run-b"; right.dispatchEvent(new Event("change", { bubbles: true })); });
  await toggle();
  expect(select("compare-right-run").value).toBe("run-b");
  expect(status()?.textContent).toBe("");
});
