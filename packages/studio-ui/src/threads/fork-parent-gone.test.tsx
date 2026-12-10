// A fork whose parent run is not on its thread any more (a rollback deleted it) is named without reading that parent:
// the parent's read is a 404 on every load of the conversations list. A parent still on the thread is read as before.
// The real row, rendered once in Node; the run reads and the connection are stubbed.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { railThread } from "./shown-thread.js";
import { ThreadRow } from "./ThreadRow.js";

const reads = vi.hoisted(() => ({ values: new Map<string, unknown>(), asked: [] as string[] }));
vi.mock("../app/hooks.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => {
    reads.asked.push(key);
    return reads.values.has(key) ? { state: "ready", value: reads.values.get(key) } : { state: "loading" };
  } }));
vi.mock("../connection/ConnectionProvider.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../connection/ConnectionProvider.js")>(),
  useOptionalConnection: () => ({ gate: { kind: "connecting" }, connection: { info: undefined } }) }));

const lineage = (parentRunId: string): StudioRunLineage => ({
  relation: "fork", parentRunId, parentCheckpointId: "cp-1", parentStep: 2, rootRunId: parentRunId,
  editedNodeIds: ["research"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-16T00:00:02Z"
});
const run = (id: string, parentRunId?: string) => ({ id, status: "succeeded", threadId: "t-1", createdAt: "2026-11-16T00:00:00Z", checkpoints: [], nodes: {},
  steps: [], ...(parentRunId === undefined ? {} : { lineage: lineage(parentRunId) }) }) as unknown as StudioRunView;
const thread = (runs: readonly Record<string, unknown>[]) => ({
  id: "t-1", entryId: "support", name: "Support conversation", metadata: {}, status: "idle", runCount: runs.length, runs,
  lastRunId: "fork", lastRunStatus: "succeeded", createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z"
}) as unknown as StudioThread;
const render = (shown: StudioThread) => renderToStaticMarkup(<ThreadRow shown={railThread(shown, new Set())} current currentRunId={undefined} showEntry={false}
  openThread={() => undefined} openRun={() => undefined} rename={() => undefined} askDelete={() => undefined} copy={() => undefined}
  saveMetadata={() => Promise.resolve()} />);

afterEach(() => { reads.values.clear(); reads.asked.length = 0; });

describe("a fork's row whose parent is not on the thread", () => {
  it("is named without reading the parent", () => {
    reads.values.set("run-edits:fork", run("fork", "gone"));
    const html = render(thread([{ id: "first", status: "succeeded" }, { id: "fork", status: "succeeded", parentRunId: "gone", relation: "fork" }]));
    expect(reads.asked).toContain("run-edits:fork");
    expect(reads.asked).not.toContain("run-edits:gone");
    expect(/data-testid="thread-run-edited"[^>]*>([^<]*)</.exec(html)?.[1]).toMatch(/^Fork/);
  });

  it("reads a parent that is still on the thread", () => {
    reads.values.set("run-edits:fork", run("fork", "parent"));
    render(thread([{ id: "parent", status: "succeeded" }, { id: "fork", status: "succeeded", parentRunId: "parent", relation: "fork" }]));
    expect(reads.asked).toContain("run-edits:parent");
  });
});
