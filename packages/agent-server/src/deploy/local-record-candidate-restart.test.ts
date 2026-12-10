// Which receipt commits a front cutover: the reserved activation's own, or the reserved candidate's restart receipt (Docker
// restarted it under its policy after the port hand-off). Real record files and CAS; no Docker.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { commitPendingCutover, localNames, readLocalRecord, reservePendingCutover, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "candidate-restart-fixture", PREFIX = "fixture";
const OLD = { deploymentId: NAME, revision: 1, runtimeId: "old-runtime", incarnation: "old-boot" };
const CANDIDATE = { deploymentId: NAME, revision: 2, runtimeId: "new-runtime", incarnation: "new-boot" };
// The reserved activation expects generation 7, so it commits 8; a restart of the winner commits 9 or later.
const REQUEST = { operationId: "front-one", runtime: CANDIDATE, expectedAdmissionGeneration: 7 };
const MANAGED = { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:19001",
  receipt: { phase: "active" as const, operationId: "bootstrap", runtime: OLD, committedAdmissionGeneration: 7 } };
const FRONT = { containerId: "c".repeat(64), network: localNames(PREFIX, NAME).network, generation: 1, targetRevision: 1 };
const STEP = { fromGeneration: 1, toGeneration: 2, fromRevision: 1, toRevision: 2 };
const SCRATCH = fileURLToPath(new globalThis.URL("../../.omega", import.meta.url));
const RESTARTED = { ...CANDIDATE, runtimeId: "new-runtime-again", incarnation: "new-boot-again" };
const restart = (runtime = RESTARTED, committedAdmissionGeneration = 9, operationId = `restart-${runtime.incarnation}`) =>
  ({ phase: "active" as const, operationId, runtime, committedAdmissionGeneration });
let root: string;
const read = () => readLocalRecord(root, NAME)!;

async function seed(front: boolean): Promise<void> {
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "candidate-restart-"));
  writeLocalRecord(root, {
    schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18080, volume: "fixture-data", studio: true, current: 1,
    revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }],
    managed: MANAGED, ...(front ? { front: FRONT } : {})
  } as LocalDeploymentRecord, 0);
  (reservePendingCutover as unknown as (...args: unknown[]) => void)(root, NAME, read().generation!, REQUEST, "b".repeat(64), "http://127.0.0.1:19002", 18081,
    front ? STEP : undefined);
}
/** The record a commit writes: revision 2 live, and behind a front the front at the new target. */
function next(front: boolean): LocalDeploymentRecord {
  const record = read();
  return { ...record, current: 2, revisions: [{ ...record.revisions[0]!, status: "replaced" },
    { revision: 2, image: "fixture:r2", container: "fixture-r2", createdAt: "2026-01-02T00:00:00Z", status: "live", bundleSha256: "c", contentSha256: "d" }],
    ...(front ? { front: { ...FRONT, generation: 2, targetRevision: 2 } } : {}) } as LocalDeploymentRecord;
}
const commit = (receipt: unknown, front = true) => commitPendingCutover(root, next(front), read().generation!, receipt as never);
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("committing a front cutover with the reserved candidate's restart receipt", () => {
  it("accepts the reserved candidate's own restart receipt: same revision, a new incarnation, committed after the reserved activation", async () => {
    await seed(true);
    commit(restart());
    expect(read()).toMatchObject({ current: 2, managed: { containerId: "b".repeat(64), receipt: restart() } });
    expect(read().pendingCutover).toBeUndefined();
  });

  it("refuses a restart receipt that keeps the reserved incarnation", async () => {
    await seed(true);
    expect(() => commit(restart(CANDIDATE))).toThrow();
    expect(read().pendingCutover).toBeDefined();
  });

  it("refuses a restart receipt committed at exactly the reserved activation's generation", async () => {
    await seed(true);
    expect(() => commit(restart(RESTARTED, 8))).toThrow();
    expect(read().pendingCutover).toBeDefined();
  });

  it("refuses a bootstrap receipt in place of a restart receipt", async () => {
    await seed(true);
    expect(() => commit(restart(RESTARTED, 9, `bootstrap-${RESTARTED.incarnation}`))).toThrow();
    expect(read().pendingCutover).toBeDefined();
  });

  it("refuses another revision's restart receipt", async () => {
    await seed(true);
    expect(() => commit(restart({ ...RESTARTED, revision: 3 }))).toThrow();
    expect(read().pendingCutover).toBeDefined();
  });

  it("a front-less cutover never commits by a restart receipt: only the reserved activation's own receipt", async () => {
    await seed(false);
    expect(() => commit(restart(), false)).toThrow();
    expect(read().pendingCutover).toBeDefined();
    commit({ phase: "active", operationId: REQUEST.operationId, runtime: CANDIDATE, committedAdmissionGeneration: 8 }, false);
    expect(read()).toMatchObject({ current: 2, managed: { receipt: { operationId: REQUEST.operationId, committedAdmissionGeneration: 8 } } });
  });
});
