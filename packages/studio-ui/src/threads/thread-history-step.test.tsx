// Deterministic component interactions: the history drawer over a mocked connection; not browser evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioClient, StudioHistoryPage, StudioRunView } from "@omega/studio-protocol/client";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { parseRoute } from "../router/routes.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState, useLive: () => true }));

function saved(id: string, runId: string, minute: number, superstep: number, completed: readonly string[], phase = "after_superstep"): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), superstep, phase,
    state: { count: superstep + 1 }, completedNodeIds: [...completed], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
  } } as StudioCheckpointState;
}
// Turn 1, oldest first: its steps on the map are these four, then its finished point.
const turn = [
  saved("a-start", "run-a", 1, -1, []),
  saved("a-input", "run-a", 2, 0, ["input"]),
  saved("a-research", "run-a", 3, 1, ["input", "research"]),
  saved("a-final", "run-a", 4, 2, ["input", "research", "final"]),
  saved("a-done", "run-a", 5, 2, ["input", "research", "final"], "finished")
];
const newer = Array.from({ length: 17 }, (_, index) => saved(`b-${index}`, "run-b", 100 - index, index, ["input"]));
// The first page ends inside Turn 1, and the read of its older points fails: its two oldest points are not on the page.
const first: StudioHistoryPage = { order: "newest_first", items: [...newer, turn[4]!, turn[3]!, turn[2]!], before: "a-research" };
const view = { runId: "run-a", checkpoints: turn.map((item) => item.checkpoint) } as unknown as StudioRunView;

let host: ActionHost | undefined;
const api = {
  threadHistory: vi.fn<StudioClient["threadHistory"]>(async (_thread, page) => { if (page?.before !== undefined) throw new Error("offline"); return first; }),
  getRun: vi.fn(async (runId: string) => { if (runId !== "run-a") throw new Error("unknown run"); return view; })
};
const location = { hash: "#/e/entry?run=run-b", pathname: "/", search: "" };
beforeEach(() => {
  vi.clearAllMocks();
  location.hash = "#/e/entry?run=run-b";
  vi.stubGlobal("window", { location, history: { replaceState: vi.fn() }, dispatchEvent: vi.fn() });
  connectionState.connection.call.mockImplementation((callback: (client: typeof api) => Promise<unknown>) => callback(api));
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

async function openPoint(checkpointId: string) {
  host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="entry" runId="run-b" run={undefined} threadId="thread-one" focus={undefined} />);
  await host.settle();
  const rows = controls(host.tree, "thread-history-checkpoint") as unknown as { props: { onToggle: (event: unknown) => void } }[];
  const ids = first.items.map((item) => item.checkpoint.id);
  rows[ids.indexOf(checkpointId)]!.props.onToggle({ currentTarget: { open: true } });
  await host.settle();
  const route = parseRoute(location.hash);
  return { runId: "runId" in route ? route.runId : undefined, step: "step" in route ? route.step : undefined };
}

describe("opening a saved point moves the map to its own step", () => {
  it("counts the run's earlier steps even when they are not on the history page", async () => {
    expect(await openPoint("a-research")).toEqual({ runId: "run-a", step: 3 });
  });
  it("puts the run's last step at its place on the map", async () => {
    expect(await openPoint("a-final")).toEqual({ runId: "run-a", step: 4 });
  });
  it("shows the run's end for its finished point", async () => {
    expect(await openPoint("a-done")).toEqual({ runId: "run-a", step: undefined });
  });
});
