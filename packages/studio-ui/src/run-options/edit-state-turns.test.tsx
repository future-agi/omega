// Edit state on each turn: offered only where that turn's own run has a checkpoint update_state takes (after a step, with
// a next step; on a bridge entry, one mapped to the agent's own root checkpoint), and the editor opens only once the page
// has read the turn it moved to. Registry/module driven, so the assertions run against the base without import errors.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";
import * as turnMoves from "../app/turn-moves.js";
import * as menuItems from "./menu-items.js";
import * as turnActions from "../story/turn-actions.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const checkpoint = (id: string, next: readonly string[], bridge?: unknown): StudioCheckpoint => ({
  id, superstep: 0, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["counter"], scheduledNodeIds: [...next],
  nextNodeIds: [...next], matchedEdgeIds: [], state: { nodes: { counter: { count: 1 } }, ...(bridge === undefined ? {} : { bridge }) }
} as StudioCheckpoint);
function view(id: string, checkpoints: readonly StudioCheckpoint[], status: StudioRunView["status"] = "succeeded"): StudioRunView {
  return {
    id, workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread-one", status, createdAt: "2026-11-16T00:00:00Z",
    updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null, output: null, supersteps: 1, checkpoints: [...checkpoints],
    steps: [{ nodeId: "counter", kind: "tool", status: "succeeded", superstep: 0, startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: { count: 1 } }]
  };
}
const record = (runView: StudioRunView) => ({ runId: runView.id, status: runView.status, view: runView, totals: undefined, decisions: [], live: undefined });
const mapped = { entryId: "entry", sdkCheckpoint: { threadId: "thread-one", checkpointNs: "", checkpointId: "native-1" } };

type Factory = (input: Record<string, unknown>) => { available?: (runId: string) => boolean } | undefined;
type ForRecord = (actions: readonly unknown[], record: unknown) => readonly { id: string; available?: (runId: string) => boolean }[];
function factory(): Factory {
  const found = (menuItems as Record<string, unknown>).editStateTurnAction;
  expect(typeof found).toBe("function");
  return found as Factory;
}
function forRecord(): ForRecord {
  const found = (turnActions as Record<string, unknown>).turnActionsFor;
  expect(typeof found, "turnActionsFor must be exported").toBe("function");
  return found as ForRecord;
}
const shown = runFromView(view("run-new", [checkpoint("cp-new", ["next"])]));
const action = (bridge = false) => factory()({ model: shown, lastRunId: "run-new", threadIdle: true, bridge, threadId: "thread-one", openShown: vi.fn(), openOn: vi.fn() })!;

describe("Edit state per turn", () => {
  it("is offered on an earlier turn only when that turn's own run has a writable checkpoint", () => {
    const edit = action();
    const offered = (runView: StudioRunView) => forRecord()([edit], record(runView)).some((item) => item.available?.(runView.id) !== false);
    expect(offered(view("run-old", [checkpoint("cp-old", ["next"])]))).toBe(true);
    expect(offered(view("run-none", []))).toBe(false);
    expect(offered(view("run-ends", [checkpoint("cp-ends", [])]))).toBe(false);
    expect(offered(view("run-busy", [checkpoint("cp-busy", ["next"])], "running"))).toBe(false);
  });

  it("on a bridge entry, needs the turn's checkpoint mapped to the agent's own root checkpoint on this thread", () => {
    const edit = action(true);
    const offered = (runView: StudioRunView) => forRecord()([edit], record(runView)).some((item) => item.available?.(runView.id) !== false);
    expect(offered(view("run-plain", [checkpoint("cp-plain", ["next"])]))).toBe(false);
    expect(offered(view("run-mapped", [checkpoint("cp-mapped", ["next"], mapped)]))).toBe(true);
    expect(offered(view("run-other", [checkpoint("cp-other", ["next"], { ...mapped, sdkCheckpoint: { ...mapped.sdkCheckpoint, threadId: "thread-two" } })]))).toBe(false);
  });

  it("the shared predicate refuses a run whose only checkpoints have no next step", () => {
    const available = (menuItems.editStateMenuItem.available as (run: unknown, lastRunId?: string | null, idle?: boolean) => boolean);
    expect(available(runFromView(view("run-new", [checkpoint("cp-ends", [])])), "run-new", true)).toBe(false);
    expect(available(shown, "run-new", true)).toBe(true);
  });
});

describe("Edit state on another turn waits for that turn's run to be read", () => {
  let host: ActionHost | undefined;
  afterEach(() => { host?.unmount(); host = undefined; });
  it("opens the editor only once the page shows the model of the turn it moved to", () => {
    const drawers = { openDrawer: vi.fn(), close: vi.fn(), open: undefined } as unknown as turnMoves.TurnMovesInput["drawers"];
    const showRun = vi.fn();
    const input = { routeRunId: "run-a", runId: "run-a", modelRunId: "run-a" };
    let moves: turnMoves.TurnMoves | undefined;
    const Probe = () => { moves = turnMoves.useTurnMoves({ ...input, drawers, runAgain: vi.fn(), showRun }); return null; };
    host = new ActionHost(() => <Probe />);
    (moves!.openDrawer as (runId: string, drawer: string) => void)("run-b", "edit-state");
    host.render();
    expect(showRun).toHaveBeenCalledExactlyOnceWith("run-b");
    Object.assign(input, { routeRunId: "run-b", runId: "run-b" }); host.render();
    expect(drawers.openDrawer).not.toHaveBeenCalled();
    Object.assign(input, { modelRunId: "run-b" }); host.render();
    expect(drawers.openDrawer).toHaveBeenCalledExactlyOnceWith("edit-state");
  });
});
