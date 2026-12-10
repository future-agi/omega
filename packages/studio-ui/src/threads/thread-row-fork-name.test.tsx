// A fork's row in the conversations list goes by one name: its title (the tooltip and accessible description) says the
// same full name as the words shown beside it ("Fork: notes changed at Research"), never the bare kind "Fork".
// The real row, rendered once in Node; the run reads and the connection are stubbed.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { railThread } from "./shown-thread.js";
import { ThreadRow } from "./ThreadRow.js";

const reads = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../app/hooks.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => (reads.has(key) ? { state: "ready", value: reads.get(key) } : { state: "loading" }) }));
vi.mock("../connection/ConnectionProvider.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../connection/ConnectionProvider.js")>(),
  useOptionalConnection: () => ({ gate: { kind: "connecting" }, connection: { info: undefined } }) }));

const lineage: StudioRunLineage = {
  relation: "fork", parentRunId: "parent", parentCheckpointId: "cp-1", parentStep: 2, rootRunId: "parent",
  editedNodeIds: ["research"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-16T00:00:02Z"
};
const checkpoint = (id: string, notes: string) => ({ id, phase: "after_superstep", superstep: 1, matchedEdgeIds: [], state: { nodes: { research: { notes } }, state: {} } });
const step = (nodeId: string, superstep: number, output?: unknown) => ({
  nodeId, superstep, output, kind: "tool", status: "succeeded", input: null, startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z"
});
const parent = { id: "parent", status: "succeeded", threadId: "t-1", createdAt: "2026-11-16T00:00:00Z", checkpoints: [checkpoint("cp-1", "old")],
  nodes: {}, steps: [step("input", 0, { message: "Hello" }), step("research", 1, { notes: "old" })] } as unknown as StudioRunView;
const fork = { ...parent, id: "fork", status: "succeeded", lineage, checkpoints: [checkpoint("fork-cp", "new")] } as unknown as StudioRunView;
const thread = {
  id: "t-1", entryId: "support", name: "Support conversation", metadata: {}, status: "idle", runCount: 2,
  runs: [{ id: "parent", status: "succeeded" }, { id: "fork", status: "succeeded", parentRunId: "parent", relation: "fork" }],
  lastRunId: "fork", lastRunStatus: "succeeded", createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z"
} as unknown as StudioThread;

afterEach(() => reads.clear());

describe("a fork's row in the conversations list", () => {
  it("has the title that says the full name shown beside it", () => {
    reads.set("run-edits:fork", fork);
    reads.set("run-edits:parent", parent);
    const html = renderToStaticMarkup(<ThreadRow shown={railThread(thread, new Set())} current currentRunId={undefined} showEntry={false}
      openThread={() => undefined} openRun={() => undefined} rename={() => undefined} askDelete={() => undefined} copy={() => undefined}
      saveMetadata={() => Promise.resolve()} />);
    const shown = /data-testid="thread-run-edited"[^>]*>([^<]*)</.exec(html)?.[1];
    expect(shown, "the row shows the fork's name").toBe("Fork: notes changed at Research");
    const title = /<button[^>]*data-run-id="fork"[^>]*title="([^"]*)"/.exec(html)?.[1];
    expect(title, "the row's title names the fork as the words beside it do").toBe(`Turn 1 · Branch 2 of 2 · ${shown}`);
  });
});
