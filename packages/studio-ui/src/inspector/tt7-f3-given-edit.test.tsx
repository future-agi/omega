// A fork's later step that used the edit shows the edited field and its new value, marked, under "It was given", even
// when the field is not one its short summary shows (a tool record's top-level `name`, beside its `content`). The run
// bar's "read by Final · See what changed" keeps its dot with the link, so a wrapped line never ends in " · ".
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => ({ ...(await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()), useId: () => "comparison" }));
const fixture = vi.hoisted(() => {
  const cp = (id: string, superstep: number, state: Record<string, unknown>) => ({
    id, superstep, phase: "after_superstep", createdAt: "2026-11-24T00:00:00Z", completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [],
    matchedEdgeIds: [], state
  });
  const record = (name: string, content: string) => ({ id: "t1", name, ok: true, content: { name: content, value: "[redacted]" }, metadata: {} });
  const parent = {
    id: "run-1", status: "succeeded", threadId: null, steps: [],
    checkpoints: [cp("p0", 0, {}), cp("p1", 1, { nodes: { research: record("echo_env", "STUDIO_FIXTURE_VAR") }, state: {} })]
  };
  return { cp, record, parent };
});
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = {
    gate: { kind: "ready" }, epoch: 0, info: { capabilities: [] },
    connection: { info: { capabilities: [] }, call: (read: (api: unknown) => unknown) => Promise.resolve(read({ getRun: async () => fixture.parent })) }
  };
  return { useOptionalConnection: () => value, useConnection: () => value };
});
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => ({ kind: "numbered", runId: "run-1", number: 1 }) }));
vi.mock("../compare/RunCompare.js", () => ({ RunCompare: () => null }));
vi.mock("../compare/open-compare.js", () => ({ openCompare: () => undefined }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => undefined }));
vi.mock("./open-call.js", () => ({ usePendingCall: () => 0, takeOpenCall: () => undefined }));
vi.mock("../calls/useNodeCalls.js", () => ({ useNodeCalls: () => ({ calls: undefined, live: null, problem: undefined }) }));
vi.mock("../calls/NodeCalls.js", () => ({ NodeCalls: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));

import { runFromView } from "../run/run-model.js";
import { StepView } from "./StepView.js";
import { LineageNote } from "../fork/LineageNote.js";

const step = (nodeId: string, superstep: number, input: unknown, output: unknown) =>
  ({ nodeId, kind: "decision", status: "succeeded", superstep, startedAt: "2026-11-24T00:00:01Z", endedAt: "2026-11-24T00:00:02Z", input, output });
/** A fork of run-1 whose edit gave Research's record `edited`; Final read it. */
const forkWith = (edited: Record<string, unknown>) => ({
  id: "run-2", status: "succeeded", threadId: null,
  lineage: {
    relation: "fork", parentRunId: "run-1", parentCheckpointId: "p1", parentStep: 1, rootRunId: "run-1",
    editedNodeIds: ["research"], inheritedNodeIds: [], reason: null, createdAt: "2026-11-24T00:00:00Z"
  },
  checkpoints: [fixture.cp("c1", 1, { nodes: { research: edited }, state: {} }) as StudioCheckpoint, fixture.cp("c2", 2, { nodes: {}, state: {} }) as StudioCheckpoint],
  steps: [step("research", 1, {}, edited), step("final", 2, edited, edited)]
}) as unknown as StudioRunView;
const graph = {
  nodes: [
    { id: "research", kind: "decision", label: "Research", localId: "research", config: {}, subgraph: null, description: null },
    { id: "final", kind: "decision", label: "Final", localId: "final", config: {}, subgraph: null, description: null }
  ], edges: []
} as unknown as StudioGraphDocument;
const plain = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
/** The "It was given" block of the step view's markup. */
const given = (html: string) => /<div class="step-view-said" data-testid="step-given">[\s\S]*?<\/div>/.exec(html)?.[0] ?? "";

let host: ActionHost | undefined;
beforeEach(() => { vi.stubGlobal("document", new EventTarget()); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

async function finalStep(view: StudioRunView): Promise<string> {
  host = new ActionHost(() => <StepView run={runFromView(view)} graph={graph} nodeId="final" stepIndex={undefined} entryId="e" readOnly
    where={undefined} close={() => undefined} openFork={undefined} />);
  await host.settle();
  return renderToStaticMarkup(host.tree);
}

describe("a step that used a fork's edit shows the edited field in what it was given", () => {
  it("marks an edited field its summary does not show: Research's top-level name, beside its content", async () => {
    const html = await finalStep(forkWith(fixture.record("echo_env_EDITED_on_phone", "STUDIO_FIXTURE_VAR")));
    const block = given(html);
    // The summary still reads the record's content...
    expect(plain(block)).toContain("name: STUDIO_FIXTURE_VAR");
    // ...and the edited field and its new value are there, marked as the edit.
    expect(plain(block)).toContain("Edited name: echo_env_EDITED_on_phone");
    expect(block).toMatch(/<mark[^>]*>echo_env_EDITED_on_phone<\/mark>/);
  });
  it("names a nested edited field by its path from what the step was given, with its new value", async () => {
    const html = await finalStep(forkWith(fixture.record("echo_env", "EDITED_BY_ME")));
    const block = given(html);
    expect(plain(block)).toContain("Edited content.name: EDITED_BY_ME");
    expect(block).toMatch(/<mark[^>]*>EDITED_BY_ME<\/mark>/);
    // The unedited field beside it is not marked.
    expect(block).not.toMatch(/<mark[^>]*>\[redacted\]<\/mark>/);
  });
});

describe("the run bar's read-by line", () => {
  it("keeps the dot before See what changed with the link, so a wrapped line does not end in a dot", async () => {
    host = new ActionHost(() => <LineageNote run={runFromView(forkWith(fixture.record("echo_env_EDITED_on_phone", "STUDIO_FIXTURE_VAR")))} openRun={() => undefined} parentNumber={1} />);
    await host.settle();
    const html = renderToStaticMarkup(host.tree);
    expect(plain(html)).toContain("read by Final · See what changed");
    // A no-break space joins the dot to the link: the line can wrap before the dot, not after it.
    expect(html).toMatch(/ ·\u00a0<button[^>]*data-testid="state-changed-compare"/);
  });
});
