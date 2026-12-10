// @vitest-environment jsdom
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const saved: StudioCheckpointState = {
  runId: "saved", threadId: null,
  checkpoint: { id: "saved-1", phase: "after_superstep", superstep: 0, createdAt: "2026-11-16T00:00:00Z",
    state: {}, completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] }
};
let host: HTMLDivElement, root: Root;
const select = (id: string) => host.querySelector<HTMLSelectElement>(`[data-testid="${id}"]`)!;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "#/e/entry?run=saved");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const api = {
    checkpoint: async () => saved,
    checkpoints: async (id: string) => ({ items: id === "saved" ? [saved] : [] }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs: [
      { id: "saved", threadId: null, status: "succeeded" },
      { id: "queued", threadId: null, status: "queued" },
      { id: "no-status", threadId: null }
    ] })
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="saved"
    threadId={undefined} run={undefined} focus={undefined} />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it.each([
  { side: "left", label: "Left", other: "right", run: "queued" },
  { side: "right", label: "Right", other: "left", run: "queued" },
  { side: "right", label: "Right", other: "left", run: "no-status" }
])("explains the empty $label checkpoint picker for $run", async ({ side, label, other, run }) => {
  const runPicker = select(`compare-${side}-run`);
  await act(async () => { runPicker.value = run; runPicker.dispatchEvent(new Event("change", { bubbles: true })); });

  const notice = host.querySelector(`[role="status"][data-testid="compare-${side}-empty"]`);
  expect(notice?.textContent).toMatch(new RegExp(`^${label}: .*no saved checkpoints`, "i"));
  if (run === "queued") expect(notice?.textContent).toMatch(/it is queued/i);
  const checkpoint = select(`compare-${side}-checkpoint`);
  expect(checkpoint.disabled).toBe(true);
  expect(checkpoint.options).toHaveLength(0);
  expect(document.getElementById(checkpoint.getAttribute("aria-describedby") ?? "")).toBe(notice);
  expect(select(`compare-${other}-checkpoint`).disabled).toBe(false);
});
