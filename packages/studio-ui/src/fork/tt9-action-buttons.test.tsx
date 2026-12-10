// "Edit output and fork" on a step is an action, so it reads as a secondary button, not a body-text link.
// Deterministic static render; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { runFromView } from "../run/run-model.js";
import { NodeForkActions } from "./ForkActions.js";

const at = (second: number) => new Date(Date.parse("2026-10-31T10:00:00.000Z") + second * 1000).toISOString();
const cp = (id: string, phase: StudioCheckpoint["phase"], superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id, phase, superstep, createdAt: at(superstep + 0.6), completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...next], state: { at: id }
});
const graph = { nodes: [{ id: "input", kind: "input", label: null }, { id: "draft", kind: "agent", label: "Draft reply" }], edges: [] } as unknown as StudioGraphDocument;
const view = {
  id: "run_1", status: "succeeded", threadId: null,
  checkpoints: [cp("c0", "after_superstep", 0, ["draft"]), cp("c1", "after_superstep", 1, []), cp("c2", "finished", 1, [])],
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: at(0), endedAt: at(0.5), input: { message: "Hi" } },
    { nodeId: "draft", kind: "agent", status: "succeeded", superstep: 1, startedAt: at(1), endedAt: at(1.5), input: null, output: "Hello" }
  ]
} as unknown as StudioRunView;
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

describe("Edit output and fork", () => {
  it("is a secondary button with the same name", () => {
    const html = renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <NodeForkActions run={runFromView(view)} graph={graph} readOnly={false} openFork={() => undefined} nodeId="draft" checkpoint={undefined} />
      </ConnectionProvider>
    );
    const tag = /<button[^>]*data-testid="node-fork-edit"[^>]*>([^<]*)</.exec(html);
    expect(tag, html).not.toBeNull();
    expect(tag![0]).toContain('class="button"');
    expect(tag![0]).toContain('data-variant="secondary"');
    expect(tag![1]).toBe("Edit output and fork");
  });
});
