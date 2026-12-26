// A store with a run whose texts SQLite's JSON functions refuse: the clean-up at each start neither fails on it nor deletes what
// it cannot tell apart from the history of an Omega Agents session.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentWorkflow, JsonValue, WorkflowRunCreate } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { StudioDevStore } from "./dev-store.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const OLD = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
const DEEP = JSON.parse("[".repeat(1500) + "]".repeat(1500)) as JsonValue;
const flow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [], edges: [] };
const chat: AgentWorkflow = { ...flow, metadata: { studioAdapter: "omega-agent" } };
const recorded = (id: string, workflow = flow): WorkflowRunCreate => ({
  workflow,
  input: { input: DEEP },
  createdAt: OLD,
  streamEvents: [],
  run: {
    id,
    workflowId: "flow",
    traceId: "t",
    status: "succeeded",
    startedAt: OLD,
    endedAt: OLD,
    supersteps: 1,
    output: "done",
    steps: [],
    checkpoints: [],
  },
});

it("deletes an old run whose input is nested deeper than SQLite reads, and keeps what may be a chat's", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "omega-retention-odd-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(folder, "studio.sqlite") });
  cleanups.push(() => store.close());
  const index = (id: string, workflow = flow) =>
    store.index.start(
      {
        id,
        workflowId: "flow",
        traceId: "t",
        executionId: id,
        createdAt: OLD,
        startedAt: OLD,
        workflow,
        input: { input: DEEP },
        steps: [],
        checkpoints: [],
        status: "succeeded",
      },
      undefined,
    );
  const event = (id: string, json: string) =>
    store.sqlite
      .prepare("INSERT INTO studio_run_events (run_id, seq, kind, event_json) VALUES (?, 1, ?, ?)")
      .run(id, "workflow.started", json);
  const told = (metadata: Record<string, JsonValue>) =>
    JSON.stringify({ kind: "workflow.started", metadata: { ...metadata, input: DEEP } });

  index("deep");
  await store.runs.save(recorded("deep"));
  event("deep", told({}));
  index("deep-graph", { ...flow, metadata: { deep: DEEP } as never });
  await store.runs.save(recorded("deep-record-of-a-chat", chat));
  index("deep-graph-of-a-chat", { ...chat, metadata: { ...chat.metadata, deep: DEEP } as never });
  index("deep-event-of-a-chat");
  event("deep-event-of-a-chat", told({ omegaAgentSessionId: "s-1" }));
  for (const [id, text] of [
    ["cut", JSON.stringify(recorded("cut")).slice(0, 700)],
    ["empty", ""],
  ] as const) {
    await store.runs.save(recorded(id));
    store.sqlite
      .prepare("UPDATE omega_workflow_runs SET payload_json = ? WHERE id = ?")
      .run(text, id);
  }
  store.sqlite.prepare("UPDATE omega_workflow_runs SET updated_at = ?").run(OLD);

  const report = store.applyRetention();
  expect([...report.deletedRunIds].sort()).toEqual(["deep", "deep-graph"]);
  expect([...report.skippedRunIds].sort()).toEqual([
    "cut",
    "deep-event-of-a-chat",
    "deep-graph-of-a-chat",
    "deep-record-of-a-chat",
    "empty",
  ]);
  expect(report.applied).toBe(true);
});
