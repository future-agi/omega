// @vitest-environment jsdom
import type { StudioCheckpoint, StudioCheckpointState, StudioRunListItem } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const makeRun = (id: string, threadId: string | null, day: number): StudioRunListItem => ({ id, threadId, createdAt: `2026-11-${day}T00:00:00Z`,
  updatedAt: `2026-11-${day}T00:00:00Z`, workflowId: "entry", traceId: `trace-${id}`, entryId: "entry", project: null, lastCheckpointId: null, status: "succeeded" });
const runs = [makeRun("run-b", "thread-one", 18), makeRun("run-c", "thread_two", 17), makeRun("run-a", "thread-one", 16), makeRun("run-d", null, 15)];
const inputs: Record<string, unknown> = {
  "run-a": { message: "alpha one" },
  "run-b": { message: "Please send the quarterly forecast to my whole team before the meeting", messages: [{ role: "user", content: "Earlier turn" }] },
  "run-c": { question: "bravo first turn" },
  "run-d": "one-off workflow"
};
const snapshot = (id: string, phase: StudioCheckpoint["phase"]): StudioCheckpointState => ({ runId: "run-a", threadId: "thread-one", checkpoint: {
  id, phase, superstep: 2, createdAt: "2026-11-16T00:00:00Z", state: { input: "alpha one" }, completedNodeIds: ["final"],
  scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
const progress = snapshot("a-progress", "after_superstep"), finished = snapshot("a-finished", "finished");
let host: HTMLDivElement, root: Root;
const options = (id: string) => Array.from(host.querySelectorAll<HTMLOptionElement>(`[data-testid="${id}"] option`));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "#/e/entry?run=run-a&cmp=run-a%2Ca-finished%2Crun-a%2Ca-progress");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const api = {
    checkpoint: async (_runId: string, id: string) => id === finished.checkpoint.id ? finished : progress,
    checkpoints: async () => ({ items: [progress, finished, progress] }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs, total: runs.length + 1, nextOffset: runs.length }),
    listThreads: async () => ({ threads: [
      { id: "thread-one", name: "Forecast", runs: [{ id: "run-older" }, { id: "run-a" }, { id: "run-b" }] },
      { id: "thread_two", name: "thread_two", runs: [{ id: "run-c" }] }
    ] }),
    send: async (_method: string, path: string) => ({ request: { input: inputs[path.split("?")[0]!.split("/").at(-1)!] } })
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="run-a" threadId="thread-one" run={undefined} focus={undefined} />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("leads both run pickers with creation-order turn and a short input preview, with no chat name or raw id", () => {
  for (const side of ["left", "right"]) {
    const picks = options(`compare-${side}-run`);
    expect(picks.map((option) => option.value)).toEqual(["run-b", "run-c", "run-a", "run-d"]);
    expect(picks[0]?.text).toMatch(/^Turn 3 · Please send the quarterly forecast[^…]{0,5}…/);
    expect(picks[1]?.text).toMatch(/^Turn 1 · bravo first turn/);
    expect(picks[2]?.text).toMatch(/^Turn 2 · alpha one/);
    expect(picks[3]?.text).toMatch(/^one-off workflow/);
    for (const option of picks) expect(option.text).not.toContain(option.value);
  }
});

it("lists each checkpoint id once, including the linked selection", () => {
  expect(options("compare-left-checkpoint").map((option) => option.value)).toEqual(["a-progress", "a-finished"]);
  expect(options("compare-left-checkpoint").find((option) => option.selected)?.value).toBe("a-finished");
});

it("distinguishes progress and finished checkpoints from the same step and node", () => {
  const left = options("compare-left-checkpoint");
  expect(left.find((option) => option.value === "a-progress")?.text).toMatch(/^Step 3 · Progress · final/);
  expect(left.find((option) => option.value === "a-finished")?.text).toMatch(/^Step 3 · Finished · final/);
});
