// The interrupt seed is chosen AFTER cancellation, from what the interrupted runs hold then, and never fails the request.
import { StudioProtocolError } from "@omega/studio-protocol";
import { beforeEach, expect, it, vi } from "vitest";

const views = new Map<string, unknown>();
vi.mock("./run-views.js", () => ({
  readRunView: async (_state: unknown, runId: string) => {
    const view = views.get(runId);
    if (view === undefined) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404, { runId });
    return view;
  }
}));
const { interruptSeed } = await import("./thread-state-seed.js");

const state = {} as never;
const pinnedState = { runId: "B", checkpointId: "b1", values: { b: 1 } };
const run = (id: string, nodes?: unknown) => ({ id, lastCheckpointId: nodes === undefined ? null : `${id}-cp`,
  checkpoints: nodes === undefined ? [] : [{ id: `${id}-cp`, state: { nodes } }] });
beforeEach(() => views.clear());

it("seeds from an interrupted run whose first checkpoint was written by the interruption itself", async () => {
  views.set("A", run("A", { a: 1 }));
  views.set("B", run("B", { b: 2 }));
  expect(await interruptSeed(state, "t", { kind: "interrupt", pinnedState }, ["A"]))
    .toEqual({ runId: "A", checkpointId: "A-cp", values: { a: 1 } });
});

it("prefers the newest interrupted run that can seed and skips one without node state", async () => {
  views.set("A", run("A", { a: 1 }));
  views.set("C", run("C"));
  expect(await interruptSeed(state, "t", { kind: "interrupt", pinnedState }, ["A", "C"]))
    .toEqual({ runId: "A", checkpointId: "A-cp", values: { a: 1 } });
});

it("falls back to the preflight seed when the interrupted source was deleted meanwhile, instead of failing", async () => {
  expect(await interruptSeed(state, "t", { kind: "interrupt", pinnedState }, ["A"])).toEqual(pinnedState);
  expect(await interruptSeed(state, "t", { kind: "interrupt", pinnedState }, [])).toEqual(pinnedState);
});
