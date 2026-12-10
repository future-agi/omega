// A direct run callback carries core's saved run output. Core's runs table can be missing when one run settles and present
// for the next, so only a true table check may be remembered.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentWorkflow, WorkflowRunCreate } from "@omega/core";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioRunOwner, StudioRunStart } from "./run-index.js";

const AT = "2026-11-20T00:00:00.000Z";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const owner = (attempt: string): StudioRunOwner => ({ pid: process.pid, server: "recheck-server", attempt });
const start = (id: string): StudioRunStart => ({
  id, workflowId: workflow.id, traceId: TRACE, executionId: id, createdAt: AT, startedAt: AT, workflow, input: { input: "hi" }, steps: [], checkpoints: []
});
const record = (id: string, output: string): WorkflowRunCreate => ({
  workflow, input: { input: "hi" }, createdAt: AT,
  run: { id, workflowId: workflow.id, traceId: TRACE, status: "succeeded", startedAt: AT, endedAt: AT, supersteps: 0, output, steps: [], checkpoints: [] }
});

it("a missing core runs table is re-checked on the next settlement", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-core-recheck-"));
  dirs.push(dir);
  const store = await StudioDevStore.open({
    location: path.join(dir, "studio.sqlite"), runEvents: { environment: "production", revision: 1, directOrigins: ["https://hooks.example.com"] }
  });
  stores.push(store);
  const table = () => store.sqlite.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'omega_workflow_runs'").get() !== undefined;
  const settle = (id: string) => {
    store.threads.link({ runId: id, threadId: `thread_${id}`, entryId: workflow.id, createdAt: AT });
    store.policies.setWebhook(id, { webhook: "https://hooks.example.com/done", webhookContext: null });
    store.index.start(start(id), owner(`${id}-1`));
    store.index.settle(id, owner(`${id}-1`), "succeeded", { steps: [], checkpoints: [], at: AT });
    return JSON.parse(store.notices.forRun(id)[0]!.body).run.output;
  };
  const present = table();
  if (present) store.sqlite.exec("ALTER TABLE omega_workflow_runs RENAME TO omega_workflow_runs_away");
  expect(settle("early")).toBeNull();
  if (present) store.sqlite.exec("ALTER TABLE omega_workflow_runs_away RENAME TO omega_workflow_runs");
  else await store.runs.save(record("seed", "seed"));
  expect(table()).toBe(true);
  await store.runs.save(record("late", "from-core"));
  expect(settle("late")).toBe("from-core");
});
