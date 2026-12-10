// The two older call sites that read OMEGA_DEPLOY_REVISION_OVERLAP as "=== 1" now follow the default-on reader
// (store/revision-work.ts revisionOverlapEnabled): the SQLite run index and the Postgres run store both treat an unset
// variable as overlap on, `0` as off, and an unrecognised value as off. The revision overlap's accepted-work, ticket, drain and stop
// stores live in the store that holds the runs: the SQLite file, or the Postgres run store's schema.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { recoverInterruptedRuns } from "../runs/interrupted-recovery.js";
import type { StudioRunOwner, StudioRunStart } from "../runs/run-index.js";
import { postgresRunStoreRevisionOverlap, PostgresStudioRunStore } from "../runs/postgres-run-store.js";
import { StudioDevStore } from "./dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "./revision-ownership.js";

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const at = "2026-11-18T00:00:00.000Z";
const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const runtime: RuntimeIdentity = { deploymentId: "dep", revision: 1, runtimeId: "rt", incarnation: "boot-1" };
const owner: StudioRunOwner & { readonly runtime: RuntimeIdentity } = { pid: process.pid, server: "srv", attempt: "attempt-1", runtime };
const start = (id: string): StudioRunStart => ({
  id, workflowId: workflow.id, traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: id, createdAt: at, startedAt: at, workflow, input: { input: "x" }, steps: [], checkpoints: []
});

/** An expired lease whose owner was never stopped; the run index of a store opened with the variable as given. */
async function expiredRun(variable: string | undefined) {
  if (variable === undefined) vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", undefined as never); else vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", variable);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-overlap-default-"));
  dirs.push(dir);
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runEvents: { environment: "preview", revision: 1 } });
  stores.push(store);
  expect(store.revisionOwnership.register(runtime, 300_000)).toBe(1);
  expect(store.revisionOwnership.activate(runtime, 0, 1)).toBe(1);
  store.revisionOwnership.withAdmission(runtime, 1, () => store.index.start(start("run"), owner));
  store.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(runtime));
  return store;
}

describe("OMEGA_DEPLOY_REVISION_OVERLAP at the older call sites", () => {
  it("the SQLite run index leaves an expired revision run alone by default (overlap on) and recovers it with =0", async () => {
    for (const [variable, on] of [[undefined, true], ["1", true], ["on", true], ["0", false], ["off", false]] as const) {
      const store = await expiredRun(variable);
      const ended = await recoverInterruptedRuns(store.runStore.index);
      expect(ended.length === 0, `variable=${String(variable)}`).toBe(on);
      expect((await store.runStore.index.get("run"))?.status === "running", `variable=${String(variable)}`).toBe(on);
      store.close(); stores.pop();
    }
  });

  it("the Postgres run store reads the variable the same way: unset, 1, true, on and yes are on; 0, false, off, no and anything else are off", () => {
    for (const [value, on] of [[undefined, true], ["1", true], [" TRUE ", true], ["on", true], ["yes", true], ["0", false], ["false", false], ["off", false], ["no", false], ["maybe", false]] as const) {
      expect(postgresRunStoreRevisionOverlap(value === undefined ? {} : { OMEGA_DEPLOY_REVISION_OVERLAP: value }), String(value)).toBe(on);
    }
  });

  // The Postgres run store keeps the accepted-work ledger in its own schema now (runs/postgres-run-revision.ts, proven in
  // runs/postgres-run-revision.postgres.test.ts); this case pins only that it refuses a malformed call before any query.
  it("the Postgres run store's settleWork refuses a malformed call before it reaches the database", async () => {
    const unused = () => { throw new Error("settleWork must not reach the database"); };
    const store = new PostgresStudioRunStore({ query: unused, connect: unused, end: unused, on: unused } as never);
    await expect(store.index.settleWork()).rejects.toThrow("Invalid revision work");
  });
});
