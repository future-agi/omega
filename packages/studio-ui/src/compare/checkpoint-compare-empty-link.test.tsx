// @vitest-environment jsdom
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const baseHash = "#/e/entry?run=run-a";
const pairHash = `${baseHash}&cmp=run-a%2Ca1%2Crun-b%2Cb1`;
const state = (runId: string, id = runId === "run-a" ? "a1" : "b1"): StudioCheckpointState => ({
  runId, threadId: null, checkpoint: { id, superstep: 0, createdAt: "2026-11-16T00:00:00Z", state: {}, phase: "after_superstep",
    completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] }
});
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", pairHash);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function mount(checkpoint: (runId: string, id: string) => Promise<StudioCheckpointState>) {
  const api = {
    checkpoint,
    checkpoints: async (runId: string) => ({ items: runId === "empty-run" ? [] : [state(runId)] }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs: [{ id: "run-a", threadId: "one" }, { id: "run-b", threadId: "two" }, { id: "empty-run", threadId: "one" }] })
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="run-a"
    threadId="one" run={undefined} focus={undefined} />));
}
const control = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`)!;

it.each(["left", "right"])("clears a linked pair when the %s run has no saved checkpoints", async (side) => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const replace = vi.spyOn(window.history, "replaceState");
  await mount(async (runId, id) => { await pending; return state(runId, id); });
  expect(host.textContent).toContain(`Reading the ${side} checkpoint…`);
  expect(window.location.hash).toBe(pairHash);
  expect(replace).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(control(`compare-${side}-writer`)).not.toBeNull();

  const picker = control<HTMLSelectElement>(`compare-${side}-run`);
  await act(async () => { picker.value = "empty-run"; picker.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(control(`compare-${side}-empty`)?.textContent).toMatch(new RegExp(`^${side === "left" ? "Left" : "Right"}: No saved checkpoints for this run\\.`));
  expect(window.location.hash).toBe(baseHash);
});

it("clears the linked pair without substituting another checkpoint", async () => {
  const replace = vi.spyOn(window.history, "replaceState");
  await mount(async (runId, id) => state(runId, id));
  await act(async () => { control("compare-same-thread").click(); });
  expect(replace.mock.calls.map(([, , url]) => url)).toEqual([`/${baseHash}&cmp=run-a%2Ca1%2C%2C`]);
});
