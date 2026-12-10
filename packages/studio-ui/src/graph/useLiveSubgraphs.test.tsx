import type { StudioEventStream, StudioSseFrame, StudioStreamHandlers } from "@omega/studio-protocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { applyRunEvent, followedRun, startingRun, type RunModel } from "../run/run-model.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { parseRunFrame } from "../stream/frames.js";
import type { LiveSubgraphs } from "./live-subgraph.js";
import { gnode, graphDoc, runView } from "./map-test-runs.js";
import { subgraphStatus } from "./subgraph-status.js";
import { useLiveSubgraphs } from "./useLiveSubgraphs.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const h = vi.hoisted(() => ({
  connection: {
    api: { streamRun: vi.fn<(runId: string, handlers: StudioStreamHandlers) => StudioEventStream>() },
    report: vi.fn()
  }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: h.connection, epoch: 0, gate: { kind: "ready" } })
}));

const parent = gnode("parent", "workflow", { subgraph: {
  workflowId: "child", name: "Child", mode: "workflow", expanded: true, nodeCount: 1, edgeCount: 0,
  totalNodeCount: 1, entryNodeIds: ["parent:work"], outputNodeId: "parent:work"
} });
const child = gnode("parent:work", "tool", { localId: "work", parentId: parent.id, depth: 1 });
const doc = graphDoc([parent, child], []);
let model: RunModel;
let live: LiveSubgraphs;
let opened: boolean;
let host: ActionHost | undefined;
function Witness() { live = useLiveSubgraphs(model, opened); return null; }
function childFrame(kind: string): StudioSseFrame {
  return { id: undefined, event: "studio.subgraph", data: JSON.stringify({ kind: "studio.subgraph", metadata: {
    ns: [parent.id], event: { kind, workflowRunId: "child-run", nodeId: "work", superstep: 0 }
  } }) };
}

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  opened = true;
  live = [];
  h.connection.api.streamRun.mockReset().mockImplementation(() => ({
    done: deferred<void>().promise, lastEventId: () => undefined, close() {}
  }));
  h.connection.report.mockReset();
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("opened child execution subscription", () => {
  it("a run opened while queued follows running stream events and keeps child Running then Done visible", () => {
    model = followedRun(runView("queued", [], [], { id: "parent-run" }));
    host = new ActionHost(() => <Witness />);
    expect(h.connection.api.streamRun).toHaveBeenCalledTimes(1);
    const [runId, handlers] = h.connection.api.streamRun.mock.calls[0]!;
    expect(runId).toBe("parent-run");
    expect(handlers.lastEventId).toBe("0");
    const root = { event: "workflow.step.started", data: JSON.stringify({ kind: "workflow.step.started", nodeId: parent.id, superstep: 0 }) };
    model = applyRunEvent(model, parseRunFrame(root));
    expect(model.status).toBe("queued"); // The underlying model is not promoted by this event.
    expect(model.nodes[parent.id]).toBe("running");
    handlers.onFrame({ ...root, id: "1" });
    host.render();
    for (const [kind, word] of [["workflow.step.started", "Running"], ["workflow.step.finished", "Done"]] as const) {
      handlers.onFrame(childFrame(kind));
      host.render();
      const shown = subgraphStatus(model, doc, parent.id, {}, undefined, live);
      expect(NODE_STATUS_LOOK[shown.statuses![child.id]!].word).toBe(word);
      expect(handlers.signal?.aborted).toBe(false);
    }
    model = { ...model, status: "running" }; // A later view catches up; do not restart the child stream.
    host.render();
    expect(h.connection.api.streamRun).toHaveBeenCalledTimes(1);
    expect(subgraphStatus(model, doc, parent.id, {}, undefined, live).statuses?.[child.id]).toBe("done");
    opened = false;
    host.render();
    expect(handlers.signal?.aborted).toBe(true);
    expect(live).toEqual([]);
    handlers.onFrame(childFrame("workflow.step.started"));
    host.render();
    expect(live).toEqual([]);
  });

  it("a starting execution follows child events without reopening when its first parent step runs", () => {
    model = startingRun("parent-run");
    host = new ActionHost(() => <Witness />);
    expect(h.connection.api.streamRun).toHaveBeenCalledTimes(1);
    const handlers = h.connection.api.streamRun.mock.calls[0]![1];
    model = applyRunEvent(model, { kind: "step.started", nodeId: parent.id, superstep: 0 });
    host.render();
    handlers.onFrame(childFrame("workflow.step.started"));
    host.render();
    expect(h.connection.api.streamRun).toHaveBeenCalledTimes(1);
    expect(subgraphStatus(model, doc, parent.id, {}, undefined, live).statuses?.[child.id]).toBe("running");
    model = applyRunEvent(model, { kind: "end", status: "failed" });
    host.render();
    expect(handlers.signal?.aborted).toBe(true);
    expect(live).toEqual([]);
  });
});
