// The edited value a fork step shows is marked in the theme's soft primary, not the browser's yellow mark.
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
import { readFileSync } from "node:fs";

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

/** The "Uses the value edited in" line of the step view's markup. */
const usesLine = (html: string) => /<p class="step-view-edited" data-testid="step-edited-from">[\s\S]*?<\/p>/.exec(html)?.[0] ?? "";

describe("the edited value in a step that used a fork's edit", () => {
  it("marks the edited value with the edit-mark class, not a bare browser-yellow mark", async () => {
    const html = await finalStep(forkWith(fixture.record("EDITED_BY_ME", "STUDIO_FIXTURE_VAR")));
    const block = given(html);
    expect(plain(block)).toContain("Edited name: EDITED_BY_ME");
    expect(block).toMatch(/<mark class="edit-mark">EDITED_BY_ME<\/mark>/);
    // What it did: "Returned the edited name" marks it the same way.
    expect(html).toMatch(/Returned the edited/);
    expect(html).not.toMatch(/<mark>/);
    expect(html.match(/<mark class="edit-mark">/g)?.length).toBeGreaterThanOrEqual(2);
  });
  it("styles edit-mark with the soft primary background and its ink", () => {
    const css = readFileSync(new URL("./edit-mark.css", import.meta.url), "utf8");
    const rule = /\.edit-mark\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/background:\s*var\(--primary-soft\)/);
    expect(rule).toMatch(/color:\s*var\(--primary-ink\)/);
    expect(rule).toMatch(/border-radius:\s*3px/);
    expect(rule).toMatch(/padding:\s*0 2px/);
    expect(readFileSync(new URL("./StepView.tsx", import.meta.url), "utf8")).toContain('import "./edit-mark.css";');
  });
  it("puts the dot on the Uses the value edited line only with its See what changed link", async () => {
    const html = await finalStep(forkWith(fixture.record("EDITED_BY_ME", "STUDIO_FIXTURE_VAR")));
    const line = usesLine(html);
    expect(plain(line)).toBe("Uses the value edited in Research · See what changed");
    // The dot comes in with the link (joined by a no-break space), so a line without the link has no trailing dot.
    expect(line).toMatch(/Research ·\u00a0<button[^>]*data-testid="step-given-edited"/);
  });
});
