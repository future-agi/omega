// A fork's edited value, followed to the step that read it: the run bar's "read by Final" line opens the comparison
// with the run it came from (the same one the turn's ⋯ opens), and that later step's Why says it used the value edited
// in the edited step, with a link to the same change.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";

// The host runs effects without a DOM; it has no useId, so the comparison's region takes a fixed one here.
vi.mock("react", async (original) => ({ ...(await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()), useId: () => "comparison" }));
const fixture = vi.hoisted(() => {
  const cp = (id: string, superstep: number, state: Record<string, unknown>) => ({
    id, superstep, phase: "after_superstep", createdAt: "2026-11-24T00:00:00Z", completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [],
    matchedEdgeIds: [], state
  });
  const parent = {
    id: "run-1", status: "succeeded", threadId: null, steps: [],
    checkpoints: [cp("p0", 0, {}), cp("p1", 1, { nodes: { research: { content: "SAMPLE" } }, state: {} })]
  };
  const opened: unknown[] = [];
  return { cp, parent, opened };
});
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = {
    gate: { kind: "ready" }, epoch: 0, info: { capabilities: [] },
    connection: { info: { capabilities: [] }, call: (read: (api: unknown) => unknown) => Promise.resolve(read({ getRun: async () => fixture.parent })) }
  };
  return { useOptionalConnection: () => value, useConnection: () => value };
});
vi.mock("./useParentRun.js", () => ({ useParentRun: () => ({ kind: "numbered", runId: "run-1", number: 1 }) }));
vi.mock("../compare/RunCompare.js", () => ({ RunCompare: () => <div data-testid="run-compare-shown" /> }));
vi.mock("../compare/open-compare.js", () => ({ openCompare: (pair: unknown) => { fixture.opened.push(pair); } }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => undefined }));
vi.mock("../inspector/open-call.js", () => ({ usePendingCall: () => 0, takeOpenCall: () => undefined }));
vi.mock("../calls/useNodeCalls.js", () => ({ useNodeCalls: () => ({ calls: undefined, live: null, problem: undefined }) }));
vi.mock("../calls/NodeCalls.js", () => ({ NodeCalls: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));

import { runFromView } from "../run/run-model.js";
import { StepView } from "../inspector/StepView.js";
import { LineageNote } from "./LineageNote.js";

const step = (nodeId: string, superstep: number, input: unknown, output: unknown) =>
  ({ nodeId, kind: "decision", status: "succeeded", superstep, startedAt: "2026-11-24T00:00:01Z", endedAt: "2026-11-24T00:00:02Z", input, output });
const child = {
  id: "run-2", status: "succeeded", threadId: null,
  lineage: {
    relation: "fork", parentRunId: "run-1", parentCheckpointId: "p1", parentStep: 1, rootRunId: "run-1",
    editedNodeIds: ["research"], inheritedNodeIds: [], reason: null, createdAt: "2026-11-24T00:00:00Z"
  },
  checkpoints: [fixture.cp("c1", 1, { nodes: { research: { content: "SAMPLE_EDITED" } }, state: {} }), fixture.cp("c2", 2, { nodes: {}, state: {} })],
  steps: [step("research", 1, {}, { content: "SAMPLE_EDITED" }), step("final", 2, { content: "SAMPLE_EDITED" }, "Done")]
} as unknown as StudioRunView;
const graph = {
  nodes: [
    { id: "research", kind: "decision", label: "Research", localId: "research", config: {}, subgraph: null, description: null },
    { id: "final", kind: "decision", label: "Final", localId: "final", config: {}, subgraph: null, description: null }
  ], edges: []
} as unknown as StudioGraphDocument;
const plain = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

let host: ActionHost | undefined;
beforeEach(() => { vi.stubGlobal("document", new EventTarget()); fixture.opened.length = 0; });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("a fork's edited value, followed to the step that read it", () => {
  it("lets the run bar's read-by line open the comparison with the run it came from", async () => {
    host = new ActionHost(() => <LineageNote run={runFromView(child)} openRun={() => undefined} parentNumber={1} />);
    await host.settle();
    const html = renderToStaticMarkup(host.tree);
    expect(plain(html)).toContain("read by Final");
    const link = controls(host.tree, "state-changed-compare")[0];
    expect(link, "a See what changed control on the read-by line").toBeDefined();
    expect(String((link!.props as Record<string, unknown>)["aria-label"])).toContain("the run it came from");
    expect(html).not.toContain("run-compare-shown");
    link!.props.onClick!();
    host.render();
    await host.settle();
    expect(renderToStaticMarkup(host.tree)).toContain("run-compare-shown");
  });
  it("says in the later step's Why that it used the value edited in the edited step, linked to the same change", async () => {
    host = new ActionHost(() => <StepView run={runFromView(child)} graph={graph} nodeId="final" stepIndex={undefined} entryId="e" readOnly
      where={undefined} close={() => undefined} openFork={undefined} />);
    await host.settle();
    const html = renderToStaticMarkup(host.tree);
    expect(plain(html)).toContain("Uses the value edited in Research");
    const link = controls(host.tree, "step-given-edited")[0];
    expect(link, "a See what changed control in Why").toBeDefined();
    // It opens the saved points before and after the edit, not the comparison with the run it came from.
    expect(String((link!.props as Record<string, unknown>)["aria-label"])).toBe("See what changed: compare the saved points before and after the edit");
    link!.props.onClick!();
    expect(fixture.opened).toEqual([{ left: { runId: "run-1", checkpointId: "p1" }, right: { runId: "run-2", checkpointId: "c1" } }]);
  });
});
