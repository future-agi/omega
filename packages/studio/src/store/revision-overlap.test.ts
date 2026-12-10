// With revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off), recovery of a managed-revision (runtime-stamped) run needs proof that
// the exact container of the recorded runtime incarnation stopped. An expired or revoked lease fences a writer; it is not
// that proof, and no trusted proof source exists yet, so in overlap mode such a run stays unresolved: its lease, row and
// notices are unchanged. With the flag off, recovery is what it was. Real shared-file SQLite stores (two opens on one
// file), the same setup as store/revision-ownership.test.ts and store/revision-core-save.test.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow, WorkflowRunCreate } from "@omega/core";
import { recoverInterruptedRun, recoverInterruptedRuns } from "../runs/interrupted-recovery.js";
import type { StudioRunOwner, StudioRunStart } from "../runs/run-index.js";
import { StudioDevStore } from "./dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "./revision-ownership.js";

type RevisionOwner = StudioRunOwner & { readonly runtime: RuntimeIdentity };

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const at = "2026-11-18T00:00:00.000Z";
const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
const workflow: AgentWorkflow = { id: "overlap-flow", name: "Overlap flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const runtime = (incarnation: string): RuntimeIdentity => ({ deploymentId: "overlap-deployment", revision: 1, runtimeId: "overlap-runtime", incarnation });
// Every owner has this process's PID: equal PIDs in the local namespace say nothing about which incarnation is alive.
const owner = (incarnation: string): RevisionOwner => ({ pid: process.pid, server: "overlap-server", attempt: `attempt-${incarnation}`, runtime: runtime(incarnation) });
const start = (id: string): StudioRunStart => ({
  id, workflowId: workflow.id, traceId, executionId: id, createdAt: at, startedAt: at, workflow, input: { input: "fixture" }, steps: [], checkpoints: []
});
const succeeded = (id: string): WorkflowRunCreate => ({
  workflow, input: { input: "fixture" }, createdAt: at,
  run: { id, workflowId: workflow.id, traceId, status: "succeeded", startedAt: at, endedAt: "2026-11-18T00:00:01.000Z", supersteps: 0, output: "saved", steps: [], checkpoints: [] }
});

/** Two StudioDevStore opens on one file, with run events on (so a recovery would queue a notice); overlap as given. */
async function pair(overlap: boolean) {
  if (overlap) vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  else vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-overlap-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const first = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  stores.push(first);
  const second = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  stores.push(second);
  return { first, second };
}
/** A runtime-stamped run "run" owned by `a`, admitted through the revision gate. */
function admitted(store: StudioDevStore, a: RevisionOwner): void {
  expect(store.revisionOwnership.register(a.runtime, 300_000)).toBe(1);
  expect(store.revisionOwnership.activate(a.runtime, 0, 1)).toBe(1);
  store.revisionOwnership.withAdmission(a.runtime, 1, () => store.index.start(start("run"), a));
}
function expire(store: StudioDevStore, a: RevisionOwner): void {
  // An already-expired lease whose owner was never stopped: production has no caller-supplied timestamp.
  store.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(a.runtime));
}
/** Everything recovery could change, read as stored: the lease row, the run row and the notice count. */
function state(store: StudioDevStore, a: RevisionOwner) {
  return {
    lease: store.sqlite.prepare("SELECT * FROM studio_runtime_leases WHERE identity = ?").get(runtimeKey(a.runtime)),
    run: store.sqlite.prepare("SELECT *, hex(CAST(steps_json AS BLOB)) AS steps_bytes FROM studio_runs WHERE id = 'run'").get(),
    notices: store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_run_notices").get()?.n
  };
}
/** Both recovery entries, from the peer's store: the startup scan and the per-run read. */
async function recoverBoth(store: StudioDevStore): Promise<{ scan: string[]; one: boolean }> {
  const scan = await recoverInterruptedRuns(store.runStore.index);
  const entry = await store.runStore.index.get("run");
  expect(entry).toBeDefined();
  const one = await recoverInterruptedRun(store.runStore.index, entry!);
  return { scan, one };
}

describe("managed-revision recovery under OMEGA_DEPLOY_REVISION_OVERLAP", () => {
  it("same PID in different runtime incarnations cannot recover a live peer run", async () => {
    for (const overlap of [true, false]) {
      const { first, second } = await pair(overlap);
      const a = owner("boot-1");
      admitted(first, a);
      // The peer: the same runtime and PID, another incarnation, with its own lease.
      const b = owner("boot-2");
      expect(second.revisionOwnership.register(b.runtime, 300_000)).toBe(1);
      const before = state(second, a);
      expect(before.run?.status, `overlap=${String(overlap)}`).toBe("running");
      expect(await recoverBoth(second), `overlap=${String(overlap)}`).toEqual({ scan: [], one: false });
      expect(state(first, a), `overlap=${String(overlap)}`).toEqual(before);
      expect(second.index.get("run")?.owner).toEqual(a);
      expect(() => first.revisionOwnership.renew(a.runtime, 1, 300_000), `overlap=${String(overlap)}`).not.toThrow();
      for (const store of stores.splice(0).reverse()) store.close();
    }
  });

  it("expired identity cannot renew or recover without proven death", async () => {
    // Arm 1: the lease ran out, but its owner was not stopped.
    {
      const { first, second } = await pair(true);
      const a = owner("boot-1");
      admitted(first, a);
      expire(first, a);
      expect(() => first.revisionOwnership.renew(a.runtime, 1, 300_000), "an exact sequence cannot renew an expired lease").toThrow();
      const before = state(second, a);
      expect(before.lease?.phase).toBe("active");
      expect(before.lease?.sequence).toBe(1);
      expect(before.run?.status).toBe("running");
      expect(before.notices).toBe(0);
      expect(await recoverBoth(second)).toEqual({ scan: [], one: false });
      expect(second.index.endExpiredRevision("run", a, at)).toBeUndefined();
      expect(state(second, a)).toEqual(before);
      expect(state(first, a)).toEqual(before);
      for (const store of stores.splice(0).reverse()) store.close();
    }
    // Arm 2: a revoked lease fences the writer; it does not say the container stopped.
    {
      const { first, second } = await pair(true);
      const a = owner("boot-1");
      admitted(first, a);
      expect(second.revisionOwnership.revoke(a.runtime, 1)).toBe(2);
      const before = state(second, a);
      expect(before.lease?.phase).toBe("revoked");
      expect(before.lease?.sequence).toBe(2);
      expect(before.run?.status).toBe("running");
      expect(before.notices).toBe(0);
      expect(await recoverBoth(second)).toEqual({ scan: [], one: false });
      expect(second.index.endExpiredRevision("run", a, at)).toBeUndefined();
      expect(state(second, a)).toEqual(before);
    }
  });

  it("flag off keeps today's behavior", async () => {
    // Arm 1: the path with no admission row (a prepared lease, the run stamped without the gate): interrupted, lease revoked.
    {
      const { first, second } = await pair(false);
      const a = owner("boot-1");
      expect(first.revisionOwnership.register(a.runtime, 300_000)).toBe(1);
      first.index.start(start("run"), a);
      expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_admission").get()?.n).toBe(0);
      expire(first, a);
      expect(await recoverInterruptedRuns(second.runStore.index)).toEqual(["run"]);
      const after = state(first, a);
      expect(after.run?.status).toBe("interrupted");
      expect(after.run?.owner_attempt).toBeNull();
      expect(after.lease?.phase).toBe("revoked");
      expect(after.lease?.sequence).toBe(2);
      expect(after.notices).toBe(1);
      for (const store of stores.splice(0).reverse()) store.close();
    }
    // Arm 2: core saved the attempt's result before its owner went away: the run ends as core saved it.
    {
      const { first, second } = await pair(false);
      first.index.start(start("run"), { pid: process.pid, server: "overlap-server", attempt: "legacy-attempt" });
      await first.runs.save(succeeded("run"));
      const a = owner("boot-1");
      admitted(first, a);
      expire(first, a);
      const entry = await second.runStore.index.get("run");
      expect(await recoverInterruptedRun(second.runStore.index, entry!)).toBe(true);
      const after = state(first, a);
      expect(after.run?.status).toBe("succeeded");
      expect(after.lease?.phase).toBe("revoked");
      expect(after.notices).toBe(1);
    }
  });
});
