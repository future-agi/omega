// The step view says a step's time as the map's card says it: one figure from one source (the server's run totals,
// which the card reads: graph/node-times.ts), not the card's "0.1 s" beside the step view's "0.0 s" worked out from the
// record's own timestamps (grade C reconciliation). Without the card's figure the record's timestamps are the fallback.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { info: { capabilities: [] } } }) }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => undefined }));
vi.mock("./open-call.js", () => ({ usePendingCall: () => 0, takeOpenCall: () => undefined }));
vi.mock("../calls/useNodeCalls.js", () => ({
  useNodeCalls: (runId: string, nodeId: string) => ({ calls: { runId, nodeId, contentLane: "local", throughSeq: 0, calls: [], streaming: null }, live: null, problem: undefined })
}));
vi.mock("../calls/NodeCalls.js", () => ({ NodeCalls: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));
beforeEach(() => { vi.stubGlobal("document", new EventTarget()); });
afterEach(() => { vi.unstubAllGlobals(); });

import type { StudioCheckpoint, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { runFromView } from "../run/run-model.js";
import { StepView } from "./StepView.js";

const at = (ms: number) => new Date(Date.parse("2026-11-28T10:00:00.000Z") + ms).toISOString();
const node = (id: string, kind: string) => ({ id, kind, label: id, localId: id, config: {}, subgraph: null, description: null, parentId: null });
const cp = (superstep: number): StudioCheckpoint => ({
  id: `c${superstep}`, phase: "after_superstep", superstep, createdAt: at(superstep * 100 + 90), completedNodeIds: [], scheduledNodeIds: [],
  matchedEdgeIds: [], nextNodeIds: [], state: {}
});
const graph = { nodes: [node("input", "input"), node("agent", "agent"), node("final", "output")], edges: [] } as unknown as StudioGraphDocument;
// The agent's record spans 40 ms of timestamps ("0.0 s"); the server's totals for that run say 120 ms ("0.1 s").
const run = runFromView({
  id: "run_t", status: "succeeded", threadId: null, checkpoints: [cp(0), cp(1), cp(2)],
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: at(0), endedAt: at(1), input: null, output: "hi" },
    { nodeId: "agent", kind: "agent", status: "succeeded", superstep: 1, startedAt: at(100), endedAt: at(140), input: null, output: "Hello" },
    { nodeId: "final", kind: "output", status: "succeeded", superstep: 2, startedAt: at(200), endedAt: at(201), input: null, output: "Hello" }
  ]
} as unknown as StudioRunView);

const meta = (html: string) => html.match(/data-testid="step-view-meta">([^<]*)</)?.[1];
const view = (time: string | undefined) => renderToStaticMarkup(
  <StepView run={run} graph={graph} nodeId="agent" stepIndex={undefined} entryId="greeter" readOnly where={undefined}
    close={() => undefined} openFork={() => undefined} {...({ time } as Record<string, unknown>)} />
);

describe("the step view's time", () => {
  it("is the map card's figure for this run of the step", () => {
    expect(meta(view("0.1 s"))).toBe("0.1 s");
  });

  it("falls back to the record's timestamps when the card has no figure", () => {
    expect(meta(view(undefined))).toBe("0.0 s");
  });
});
