// Run actions (Continue and resume, routes/run-actions.ts) on `--run-store-url` read a run's thread link
// and its thread from Postgres. The run's link picks the execution of the entry the run started on, and the
// continuation admission finds the thread. These drive the real contextForRun with a Postgres-backed dev store (the
// Postgres cases run only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed), plus a SQLite control.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentWorkflow } from "@omega/core";
import { openStudioRunStoreUrl, StudioDevStore } from "@omega/studio";
import type { StudioExecutionContext, StudioServerState } from "@omega/studio/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: Array<() => Promise<void> | void> = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-run-actions-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as unknown as { dropPostgresStudioRunStoreSchema(url: string, schema: string): Promise<void> };
  await testing.dropPostgresStudioRunStoreSchema(url!, "omega_studio");
}

async function openDevStore(external: boolean): Promise<StudioDevStore> {
  const location = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  if (!external) {
    const devStore = await StudioDevStore.open({ location });
    cleanups.push(() => devStore.close());
    return devStore;
  }
  const stores = await openStudioRunStoreUrl(url!, {});
  const devStore = await StudioDevStore.open({
    location, runs: stores.runs,
    runStore: {
      index: stores.store.index, events: stores.store.events, threads: stores.store.threads, idempotency: stores.store.idempotency,
      writeKeys: stores.store.writeKeys, notices: stores.store.notices, runProjects: stores.store.runProjects, close: () => stores.close()
    }
  });
  cleanups.push(() => devStore.close());
  return devStore;
}

/** The shipped run-actions module, from the built studio package (it is not a public export). */
async function runActions() {
  return await import(new URL("../../../studio/dist/routes/run-actions.js", import.meta.url).href) as {
    contextForRun(state: StudioServerState, runId: string): Promise<StudioExecutionContext>;
  };
}

const WORKFLOW: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] } as unknown as AgentWorkflow;
const AT = "2026-11-20T00:00:00.000Z";

/**
 * Two entries ("first", "second") declare the same graph; run_actions_1 started on "second" in thread_actions_1, with
 * the thread and link written through the records seam (Postgres on a URL, the SQLite file without one).
 */
async function linkedRun(devStore: StudioDevStore) {
  await devStore.runStore.index.start({
    id: "run_actions_1", workflowId: "flow", traceId: "", executionId: "run_actions_1", createdAt: AT, startedAt: AT,
    workflow: WORKFLOW, input: { input: "hi" }, steps: [], checkpoints: []
  } as never, { pid: process.pid, server: "run-actions-test", attempt: "attempt_1" });
  await devStore.records.threads.create({ id: "thread_actions_1", entryId: "second", name: "t", metadata: {}, createdAt: AT, updatedAt: AT });
  await devStore.records.threads.link({ runId: "run_actions_1", threadId: "thread_actions_1", entryId: "second", createdAt: AT });
  const context = (entryId: string) => ({ entryId, fixture: { workflow: WORKFLOW } }) as unknown as StudioExecutionContext;
  const executions = new Map<string, StudioExecutionContext>([["first", context("first")], ["second", context("second")]]);
  const state = { devStore, executions, reads: {}, project: { root: dir } } as unknown as StudioServerState;
  return { state, executions };
}

async function expectLinkedContext(devStore: StudioDevStore): Promise<void> {
  const { state, executions } = await linkedRun(devStore);
  const context = await (await runActions()).contextForRun(state, "run_actions_1");
  expect((context as unknown as { entryId: string }).entryId).toBe("second");
  expect(context.fixture).toBe(executions.get("second")!.fixture);
  expect(typeof context.admitContinuation).toBe("function");
  const release = await context.admitContinuation!();
  release();
}

describe("run actions without a run store URL (SQLite control)", () => {
  it("Continue context on SQLite uses the linked entry and admits on the run's thread", async () => {
    await expectLinkedContext(await openDevStore(false));
  });
});

describe.skipIf(url === undefined || url === "")("run actions on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await dropSchema(); });

  it("Continue context on a URL uses the entry and thread linked in Postgres, and admits on that thread", async () => {
    const devStore = await openDevStore(true);
    expect(devStore.runStoreExternal).toBe(true);
    await expectLinkedContext(devStore);
  });

  it("Continue admission on a URL answers 404 thread_not_found when the linked thread is not in Postgres", async () => {
    const devStore = await openDevStore(true);
    const { state } = await linkedRun(devStore);
    await devStore.records.threads.delete("thread_actions_1");
    const context = await (await runActions()).contextForRun(state, "run_actions_1");
    expect(typeof context.admitContinuation).toBe("function");
    await expect(context.admitContinuation!()).rejects.toMatchObject({ code: "thread_not_found", status: 404 });
  });
});
