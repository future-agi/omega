import { renderToStaticMarkup } from "react-dom/server";
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { ActionHost, controls, deferred } from "../presets/actions.test-helpers.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

it("refreshes the run list and both sides without showing values from the previous connection epoch", async () => {
  const hash = "#/e/entry?run=run-a&cmp=run-a%2Ca1%2Crun-b%2Cb1";
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { hash, pathname: "/", search: "" }, history: { replaceState: vi.fn() } }));
  const fresh = deferred<void>();
  const checkpoint = async (runId: string, id: string): Promise<StudioCheckpointState> => {
    const epoch = connectionState.epoch;
    if (epoch === 2) await fresh.promise;
    return { runId, threadId: null, checkpoint: { id, superstep: 0, createdAt: "2026-11-16T00:00:00Z",
      state: { count: `${runId}-${epoch}` }, phase: "after_superstep", completedNodeIds: [`node-${epoch}`], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] } };
  };
  const api = {
    checkpoint: vi.fn(checkpoint), checkpoints: vi.fn(async (runId: string) => ({ items: [await checkpoint(runId, runId === "run-a" ? "a1" : "b1")] })),
    getRun: vi.fn(async (_runId: string) => undefined),
    listRuns: vi.fn(async () => {
      const epoch = connectionState.epoch;
      if (epoch === 2) await fresh.promise;
      return { runs: ["run-a", "run-b", `run-list-${epoch}`].map((id) => ({ id, threadId: null })) };
    })
  };
  connectionState.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  const Drawer = checkpointCompareDrawer.Drawer;
  host = new ActionHost(() => <Drawer close={() => undefined} entryId="entry" runId="run-a" run={undefined} threadId={undefined} focus={undefined} />);
  await host.settle();
  const html = (id: string) => renderToStaticMarkup(<>{controls(host!.tree, id)}</>);
  expect(html("checkpoint-compare-row")).toContain("run-a-1");
  expect(html("checkpoint-compare-row")).toContain("run-b-1");
  expect(html("compare-left-run")).toContain("run-list-1");
  expect(html("compare-left-checkpoint")).toContain("node-1");

  connectionState.gate = { kind: "unreachable" }; host.render();
  connectionState.gate = { kind: "ready" }; connectionState.epoch += 1; host.render();
  expect(api.listRuns).toHaveBeenCalledTimes(2);
  expect(api.checkpoints.mock.calls.map(([id]) => id)).toEqual(["run-a", "run-b", "run-a", "run-b"]);
  expect(api.checkpoint.mock.calls).toEqual([["run-a", "a1"], ["run-b", "b1"], ["run-a", "a1"], ["run-b", "b1"]]);
  // While the new epoch's reads are pending, the last comparison stays shown (and marked stale).
  expect(html("checkpoint-compare-row")).toContain("run-a-1");
  expect(html("compare-left-run")).toContain("run-list-1");
  expect(html("compare-left-checkpoint")).toContain("node-1");

  fresh.resolve();
  await host.settle();
  expect(api.getRun.mock.calls).toEqual([["run-a"], ["run-b"], ["run-a"], ["run-b"]]);
  expect(html("checkpoint-compare-row")).toContain("run-a-2");
  expect(html("checkpoint-compare-row")).toContain("run-b-2");
  expect(html("compare-left-run")).toContain("run-list-2");
  expect(html("compare-left-checkpoint")).toContain("node-2");
});
