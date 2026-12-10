// The shape suite's thread import pass (omega dev and omega serve both answer it): a bad body, an entry the project lacks, a body over the import's own limit, and a new thread
// made from the checkpoints of one run of the runnable entry.

import { STUDIO_THREAD_IMPORT_MAX_BYTES } from "../thread-import.js";
import type { StudioShapeCall } from "./shape-runs.js";

const PATH = "/studio/v1/threads/import";

export async function exerciseThreadImport(call: StudioShapeCall, run: { readonly entryId: string; readonly input: unknown } | undefined): Promise<void> {
  await call("POST", PATH, { body: { bogus: true } });
  await call("POST", PATH, { body: " ".repeat(STUDIO_THREAD_IMPORT_MAX_BYTES + 1) + "{}" });
  const source = { url: "http://shape-suite.invalid", threadId: "shape-suite-thread" };
  const checkpoint = { id: "shape-checkpoint", phase: "finished", superstep: 0, createdAt: new Date().toISOString(), completedNodeIds: [],
    scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} };
  await call("POST", PATH, { body: { entryId: "no-such-entry", source, runs: [{ runId: "shape-run", checkpoints: [checkpoint] }] } });
  if (run === undefined) return;
  const threadId = ((await call("POST", "/studio/v1/threads", { body: { entryId: run.entryId, name: "shape suite import" } })).body as { id?: string } | undefined)?.id;
  if (threadId === undefined) return;
  const parent = (await call("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, { body: { input: run.input } })).body as
    { id?: string; checkpoints?: unknown[] } | undefined;
  if (parent?.id === undefined || parent.checkpoints === undefined || parent.checkpoints.length === 0) return;
  await call("POST", PATH, { body: { entryId: run.entryId, name: "shape suite import", source,
    runs: [{ runId: parent.id, checkpoints: parent.checkpoints.slice(0, 200) }] } });
}
