// A fork's step detail agrees with its "See what changed": What it did, on the step the edit changed and on a later
// step that used the edit, starts with the field the edit changed and its new value, marked, when the step's output
// holds it, before the rest of the record (whose summary may show another field: a tool record's `content.name`).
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

const step = (nodeId: string, superstep: number, input: unknown, output: unknown) =>
  ({ nodeId, kind: "decision", status: "succeeded", superstep, startedAt: "2026-11-24T00:00:01Z", endedAt: "2026-11-24T00:00:02Z", input, output });
/** A fork of run-1 whose edit gave Research's record `edited`; Final read it and returned `final`. */
const forkWith = (edited: Record<string, unknown>, final: unknown = edited) => ({
  id: "run-2", status: "succeeded", threadId: null,
  lineage: {
    relation: "fork", parentRunId: "run-1", parentCheckpointId: "p1", parentStep: 2, rootRunId: "run-1",
    editedNodeIds: ["research"], inheritedNodeIds: [], reason: null, createdAt: "2026-11-24T00:00:00Z"
  },
  checkpoints: [fixture.cp("c1", 1, { nodes: { research: edited }, state: {} }) as StudioCheckpoint, fixture.cp("c2", 2, { nodes: {}, state: {} }) as StudioCheckpoint],
  steps: [step("research", 1, {}, edited), step("final", 2, edited, final)]
}) as unknown as StudioRunView;
const graph = {
  nodes: [
    { id: "research", kind: "decision", label: "Research", localId: "research", config: {}, subgraph: null, description: null },
    { id: "final", kind: "decision", label: "Final", localId: "final", config: {}, subgraph: null, description: null }
  ], edges: []
} as unknown as StudioGraphDocument;
const plain = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
/** The "What it did" part of the step view's markup. */
const did = (html: string) => /<section class="step-view-part" data-testid="step-did">[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

let host: ActionHost | undefined;
beforeEach(() => { vi.stubGlobal("document", new EventTarget()); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

async function stepOf(view: StudioRunView, nodeId: string): Promise<string> {
  host = new ActionHost(() => <StepView run={runFromView(view)} graph={graph} nodeId={nodeId} stepIndex={undefined} entryId="e" readOnly
    where={undefined} close={() => undefined} openFork={undefined} />);
  await host.settle();
  return renderToStaticMarkup(host.tree);
}

describe("What it did starts with the field the fork's edit changed", () => {
  it("on a later step that used the edit: the edited top-level name, marked, before the record's content", async () => {
    const block = did(await stepOf(forkWith(fixture.record("echo_env_EDITED", "STUDIO_FIXTURE_VAR")), "final"));
    const text = plain(block);
    expect(text).toContain("Returned the edited name: echo_env_EDITED");
    expect(block).toMatch(/<mark[^>]*>echo_env_EDITED<\/mark>/);
    const at = text.indexOf("Returned the edited name");
    expect(text.indexOf("STUDIO_FIXTURE_VAR") < 0 || at < text.indexOf("STUDIO_FIXTURE_VAR")).toBe(true);
  });

  it("on the step the edit changed: names the nested field by its path", async () => {
    const block = did(await stepOf(forkWith(fixture.record("echo_env", "EDITED_BY_ME")), "research"));
    expect(plain(block)).toContain("Edited content.name: EDITED_BY_ME");
    expect(block).toMatch(/<mark[^>]*>EDITED_BY_ME<\/mark>/);
  });

  it("says nothing of the edit when the later step's output does not hold the edited value", async () => {
    const block = did(await stepOf(forkWith(fixture.record("echo_env_EDITED", "STUDIO_FIXTURE_VAR"), "Refunds take five days."), "final"));
    expect(plain(block)).not.toContain("edited");
    expect(plain(block)).toContain("Refunds take five days.");
  });

  it("a field the edit removed is never read as a value: the set field leads, and no line prints undefined", async () => {
    const edited = { id: "t1", name: "echo_env", ok: true, content: { name: "EDITED_BY_ME" }, metadata: {} };
    for (const nodeId of ["research", "final"]) {
      const text = plain(did(await stepOf(forkWith(edited), nodeId)));
      expect(text).not.toContain("undefined");
      expect(text).toContain(nodeId === "research" ? "Edited content.name: EDITED_BY_ME" : "Returned the edited");
      host?.unmount(); host = undefined;
    }
  });

  it("an edit that only removed a field leads with nothing it did not return", async () => {
    const edited = { id: "t1", name: "echo_env", ok: true, content: { name: "STUDIO_FIXTURE_VAR" }, metadata: {} };
    const text = plain(did(await stepOf(forkWith(edited), "final")));
    expect(text).not.toContain("undefined");
    expect(text).not.toContain("Returned the edited content.value");
  });
});

describe("edited fields in words", () => {
  it("puts a set field before a removed one and says removed, not undefined", async () => {
    const { changedFields, editedPreview, editedValue } = await import("../graph/node-preview.js");
    const before = { nodes: { research: { content: { value: "old", name: "a" } } } };
    const fields = changedFields({ key: "research.content", value: { name: "b" } }, before, ["research"]);
    expect(fields.map((field) => field[0])).toEqual(["content.name", "content.value"]);
    expect(editedValue(fields[1]!)).toBe("removed");
    expect(editedPreview(fields)?.full).toBe('content.name: "b" · content.value: removed');
  });
});
