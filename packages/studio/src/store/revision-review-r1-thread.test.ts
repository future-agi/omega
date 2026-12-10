// A thread held by a runtime that is provably dead must not block the thread forever. Lease expiry alone
// never authorizes replacement (slice 25); a revoked lease, or a recorded death proof naming the holder, does. Two real
// connections on one SQLite file, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { recordRevisionRecovery } from "./revision-recovery.js";
import { reserveThreadAdmission } from "./revision-work.js";

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const claim = (revisionNumber: number, threadId: string, attemptId: string) => ({
  deploymentId: "dep-1", threadId, runId: attemptId, attemptId, runtime: runtime(revisionNumber) });
const holders = (store: StudioDevStore) => store.sqlite.prepare("SELECT thread_id, attempt_id, runtime_identity FROM studio_thread_admission").all();

/** Revision 1 holds generation 1 and the thread; revision 2 is registered but not yet the admitted runtime. */
async function held() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-review-r1-thread-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location: file, runEvents: { environment: "preview", revision } });
    stores.push(store);
    return store;
  };
  const first = await open(1), second = await open(2);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  first.revisionOwnership.register(runtime(1), 60_000);
  first.revisionOwnership.activate(runtime(1), 0, 1);
  expect(reserveThreadAdmission(first.sqlite, claim(1, "thread-1", "attempt-old"))).toEqual({ reserved: true });
  second.revisionOwnership.register(runtime(2), 60_000);
  /** Revision 2 becomes the admitted runtime (generation 2), as it does after the old one is gone. */
  const takeOver = () => second.revisionOwnership.activate(runtime(2), 1, 1);
  const death = () => recordRevisionRecovery(second.sqlite, {
    deploymentId: "dep-1", oldRuntime: runtime(1), replacementRuntime: runtime(2), revisionDigest: "sha256:abc", containerId: "container-1",
    expectedGeneration: 1, resultingGeneration: 2, kind: "admission",
    deathProof: { receiptId: "death-1", deploymentId: "dep-1", containerId: "container-1", incarnation: "boot-1" } });
  return { first, second, takeOver, death };
}

describe("thread holder death proof", () => {
  it("a thread held by a runtime with a recorded death proof is admitted to a live runtime", async () => {
    const { first, second, takeOver, death } = await held();
    expect(death()).toMatchObject({ recorded: true });
    takeOver();
    expect(reserveThreadAdmission(second.sqlite, claim(2, "thread-1", "attempt-new"))).toEqual({ reserved: true });
    expect(holders(first)).toEqual([expect.objectContaining({ thread_id: "thread-1", attempt_id: "attempt-new" })]);
  });

  it("a thread held by a runtime whose lease is revoked is admitted to a live runtime", async () => {
    const { first, second, takeOver } = await held();
    first.sqlite.exec("UPDATE studio_runtime_leases SET phase = 'revoked' WHERE identity LIKE '%runtime-1%'");
    takeOver();
    expect(reserveThreadAdmission(second.sqlite, claim(2, "thread-1", "attempt-new"))).toEqual({ reserved: true });
    expect(holders(first)).toEqual([expect.objectContaining({ attempt_id: "attempt-new" })]);
  });

  it("(control) a holder whose lease merely expired, with no death proof, still refuses", async () => {
    const { first, second, takeOver } = await held();
    first.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity LIKE '%runtime-1%'");
    takeOver();
    expect(reserveThreadAdmission(second.sqlite, claim(2, "thread-1", "attempt-new"))).toEqual({ reserved: false, runId: "attempt-old", attemptId: "attempt-old" });
    expect(holders(first)).toEqual([expect.objectContaining({ attempt_id: "attempt-old" })]);
  });

  it("(control) a live holder still refuses another attempt", async () => {
    const { first, second } = await held();
    expect(reserveThreadAdmission(first.sqlite, claim(1, "thread-1", "attempt-other"))).toEqual({ reserved: false, runId: "attempt-old", attemptId: "attempt-old" });
    expect(holders(second)).toHaveLength(1);
  });

  it("(control) a death proof for another runtime does not free the thread", async () => {
    const { first, second, takeOver } = await held();
    second.revisionOwnership.register(runtime(3), 60_000);
    takeOver();
    expect(recordRevisionRecovery(second.sqlite, {
      deploymentId: "dep-1", oldRuntime: runtime(3), replacementRuntime: runtime(2), revisionDigest: "sha256:abc", containerId: "container-3",
      expectedGeneration: 2, resultingGeneration: 3, kind: "admission",
      deathProof: { receiptId: "death-3", deploymentId: "dep-1", containerId: "container-3", incarnation: "boot-3" } })).toMatchObject({ recorded: false });
    expect(reserveThreadAdmission(second.sqlite, claim(2, "thread-1", "attempt-new"))).toMatchObject({ reserved: false });
    expect(holders(first)).toEqual([expect.objectContaining({ attempt_id: "attempt-old" })]);
  });
});
