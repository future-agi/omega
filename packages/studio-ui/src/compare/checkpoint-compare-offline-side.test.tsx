// @vitest-environment jsdom
// S2/S3: a side that cannot load while offline says so in that side only, with a Retry, and loads by itself when the
// connection is back; the other side keeps its values. "Could not be read" is for a checkpoint the server refuses.
import { StudioClientError, type StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } as { kind: string } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const OFFLINE = "Can't load while offline. It loads when the connection is back.";
const state = (runId: string, id: string): StudioCheckpointState => ({ runId, threadId: null, checkpoint: {
  id, superstep: 0, createdAt: "2026-11-16T00:00:00Z", state: { answer: `${runId} answer` }, phase: "after_superstep",
  completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
const ids: Record<string, string> = { "run-a": "a1", "run-b": "b1", "run-c": "c1" };
let network = true;
let refused: Record<string, number> = {};
let host: HTMLDivElement, root: Root;
const control = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const side = (name: "left" | "right") => host.querySelector(`section[aria-label="Comparison"] [data-testid^="compare-${name}-"]`);
const reach = async () => {
  if (!network) throw new TypeError("Failed to fetch");
};

const api = {
  checkpoint: async (runId: string, id: string) => {
    await reach();
    if (refused[runId] !== undefined) throw new StudioClientError(refused[runId]!, "x", "refused");
    return state(runId, id);
  },
  checkpoints: async (runId: string) => { await reach(); return { items: [state(runId, ids[runId]!)] }; },
  getRun: async () => undefined,
  listRuns: async () => { await reach(); return { runs: ["run-a", "run-b", "run-c"].map((id) => ({ id, threadId: null })), nextOffset: null }; }
};

function render() {
  return act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="run-a" threadId={undefined} run={undefined} focus={undefined} />));
}
async function settle() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function pickRight(runId: string) {
  const picker = control<HTMLSelectElement>("compare-right-run")!;
  await act(async () => { picker.value = runId; picker.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  network = true; refused = {}; session.epoch = 1; session.gate = { kind: "ready" };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  window.history.replaceState(null, "", "#/e/entry?run=run-a&cmp=run-a%2Ca1%2Crun-b%2Cb1");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await render();
  await settle();
  expect(control("checkpoint-compare-row")?.textContent).toContain("run-b answer");
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("says only the side changed while offline cannot load, keeps the other side, and loads it on reconnect", async () => {
  network = false; session.gate = { kind: "offline" };
  await render();
  await pickRight("run-c");

  const right = control("compare-right-offline");
  expect(right?.textContent).toContain(OFFLINE);
  expect(host.textContent).not.toContain("could not be read");
  expect(control("compare-left-writer")).not.toBeNull();
  expect(control("compare-side-row")?.textContent).toContain("run-a answer");
  expect(right?.querySelector("button")?.textContent).toBe("Retry");

  network = true; session.gate = { kind: "ready" }; session.epoch = 2;
  await render();
  await settle();
  expect(control("compare-right-offline")).toBeNull();
  expect(control("compare-right-writer")).not.toBeNull();
  expect(control("checkpoint-compare-row")?.textContent).toContain("run-c answer");
});

it("loads the side again from its Retry", async () => {
  network = false; session.gate = { kind: "offline" };
  await render();
  await pickRight("run-c");
  expect(control("compare-right-offline")?.textContent).toContain(OFFLINE);

  network = true;
  await act(async () => { control("compare-right-offline")!.querySelector("button")!.click(); });
  await settle();
  expect(control("compare-right-offline")).toBeNull();
  expect(control("checkpoint-compare-row")?.textContent).toContain("run-c answer");
});

it.each([[404, "This checkpoint is gone."], [500, "This checkpoint could not be read."]])(
  "keeps the server's answer %s for that side only, with the healthy side shown", async (status, words) => {
    refused = { "run-c": status };
    await pickRight("run-c");
    expect(side("right")?.textContent).toBe(`Right: ${words}`);
    expect(control("compare-right-offline")).toBeNull();
    expect(host.textContent).not.toContain(OFFLINE);
    expect(control("compare-left-writer")).not.toBeNull();
    expect(control("compare-side-row")?.textContent).toContain("run-a answer");
  });
