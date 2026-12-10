// A checkpointed event and the index checkpoint it carries are stored in one write: after each recorded checkpoint the
// log ends with that event and the index names that checkpoint, and an index write that throws stores neither.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowStreamEvent } from "@omega/core";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioRunRecorder } from "./checkpoint-persistence.js";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(): Promise<StudioDevStore> {
  const scratch = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "studio-checkpoint-write-"));
  dirs.push(dir);
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  stores.push(store);
  return store;
}

const workflow: AgentWorkflow = {
  id: "two-steps", name: "Two steps", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "input-final", source: "input", target: "final" }]
};
const input = { input: { value: "kept" } };

describe("checkpointed event writes", () => {
  it("stores each checkpointed event with the index checkpoint it carries", async () => {
    const store = await open();
    const owner = { pid: process.pid, server: "checkpoint-write-server", attempt: "attempt-1" };
    const recorder = new StudioRunRecorder(store.index, store.events, owner, { kind: "new", workflow, input });
    const seen: string[] = [];
    const record = (event: AgentWorkflowStreamEvent) => {
      const recorded = recorder.record(event);
      if (event.kind !== "workflow.checkpointed") return;
      const log = store.events.list(recorded.runId);
      expect(log.at(-1)).toEqual({ seq: recorded.seq, event: recorded.json });
      expect(store.index.get(recorded.runId)?.lastCheckpointId).toBe(event.checkpoint!.id);
      seen.push(event.checkpoint!.id);
    };
    const run = await new AgentWorkflowRunner({ onEvent: record }).run(workflow, input);
    expect(run.status).toBe("succeeded");
    expect(seen.length).toBeGreaterThan(0);
  });

  it("stores neither the event nor the checkpoint when the index write throws", async () => {
    const store = await open();
    const owner = { pid: process.pid, server: "checkpoint-write-server", attempt: "attempt-2" };
    const recorder = new StudioRunRecorder(store.index, store.events, owner, { kind: "new", workflow, input });
    const refused = new Error("index write refused");
    let runId: string | undefined;
    let before: { readonly count: number; readonly checkpoint: string | undefined } | undefined;
    let failure: unknown;
    const record = (event: AgentWorkflowStreamEvent) => {
      if (before !== undefined) return; // Do not record any further runner events after the checkpoint refusal.
      if (event.kind === "workflow.checkpointed" && runId !== undefined) {
        before = { count: store.events.count(runId), checkpoint: store.index.get(runId)?.lastCheckpointId };
        vi.spyOn(store.index, "checkpoint").mockImplementationOnce(() => { throw refused; });
        try { recorder.record(event); } catch (error) { failure = error; }
        return;
      }
      runId = recorder.record(event).runId;
    };
    await new AgentWorkflowRunner({ onEvent: record }).run(workflow, input);
    expect(before).toBeDefined();
    expect(failure).toBe(refused);
    expect(store.events.count(runId!)).toBe(before!.count);
    expect(store.index.get(runId!)?.lastCheckpointId).toBe(before!.checkpoint);
  });
});
