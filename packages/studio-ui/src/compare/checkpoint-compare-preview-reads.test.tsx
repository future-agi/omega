// @vitest-environment jsdom
// The run pickers read input previews for a bounded set of runs, once each per connection epoch.
import type { StudioCheckpointState, StudioRunListItem } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer, PREVIEW_RUNS } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const runs: StudioRunListItem[] = Array.from({ length: 60 }, (_, i) => ({ id: `run-${i}`, threadId: "thread-one", createdAt: `2026-11-16T00:00:${String(59 - i).padStart(2, "0")}Z`,
  updatedAt: "2026-11-16T00:00:00Z", workflowId: "entry", traceId: `trace-${i}`, entryId: "entry", project: null, lastCheckpointId: null, status: "succeeded" }));
const state = (runId: string): StudioCheckpointState => ({ runId, threadId: "thread-one", checkpoint: {
  id: `${runId}-c`, phase: "after_superstep", superstep: 0, createdAt: "2026-11-16T00:00:00Z", state: {}, completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
const reads: string[] = [];
let host: HTMLDivElement, root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  reads.length = 0;
  window.history.replaceState(null, "", "#/e/entry?run=run-59");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const api = {
    checkpoint: async (runId: string) => state(runId),
    checkpoints: async (runId: string) => ({ items: [state(runId)] }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs, total: runs.length, nextOffset: null }),
    listThreads: async () => ({ threads: [] }),
    send: async (_method: string, path: string) => { reads.push(path); return { request: { input: { message: path } } }; }
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="run-59" threadId="thread-one" run={undefined} focus={undefined} />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("reads previews for the picked run and the newest runs only, each once", async () => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(reads.length).toBeLessThanOrEqual(PREVIEW_RUNS + 2);
  expect(new Set(reads).size).toBe(reads.length);
  expect(reads.some((path) => path.includes("/run-59?"))).toBe(true);
  const select = host.querySelector<HTMLSelectElement>('[data-testid="compare-right-run"]')!;
  await act(async () => { select.value = "run-40"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(new Set(reads).size).toBe(reads.length);
  expect(reads.filter((path) => path.includes("/run-40?"))).toHaveLength(1);
});
