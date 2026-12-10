// A reserved cutover belongs to its receipt-validated finalizer: ordinary record writes keep it,
// and a managed record only moves under a generation check.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitPendingCutover, readLocalRecord, reservePendingCutover, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "pending-guard-fixture";
const URL = "http://127.0.0.1:19003";
const OLD = { deploymentId: NAME, revision: 1, runtimeId: "old-runtime", incarnation: "old-boot" };
const CANDIDATE = { deploymentId: NAME, revision: 2, runtimeId: "new-runtime", incarnation: "new-boot" };
const REQUEST = { operationId: "guard-one", runtime: CANDIDATE, expectedAdmissionGeneration: 7 };
const RECEIPT = { phase: "active" as const, operationId: REQUEST.operationId, runtime: CANDIDATE, committedAdmissionGeneration: 8 };
const MANAGED = { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:19001",
  receipt: { phase: "active" as const, operationId: "bootstrap", runtime: OLD, committedAdmissionGeneration: 7 } };
const SCRATCH = fileURLToPath(new globalThis.URL("../../.omega", import.meta.url));
type Fields = LocalDeploymentRecord & { managed?: unknown; pendingCutover?: unknown };
let root: string;
const read = () => readLocalRecord(root, NAME)! as Fields;
const withoutPending = (): Fields => {
  const copy = { ...read() };
  delete copy.pendingCutover;
  return copy;
};
const nextRecord = (): LocalDeploymentRecord => ({ ...withoutPending(), current: 2, port: 18081, revisions: [
  { ...read().revisions[0]!, status: "replaced" },
  { ...read().revisions[0]!, revision: 2, image: "fixture:r2", container: "fixture-r2" }
] });

beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "pending-guard-"));
  writeLocalRecord(root, {
    schema: "omega-local-deployment/1", name: NAME, prefix: "fixture", port: 18080, volume: "fixture-data", studio: true, current: 1,
    revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }],
    managed: MANAGED
  } as LocalDeploymentRecord, 0);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("pending cutover and managed record guards", () => {
  it("a managed record refuses an ordinary write without a generation check", () => {
    const before = read();
    expect(() => writeLocalRecord(root, { ...withoutPending(), port: 18090 })).toThrow(/generation/i);
    expect(read()).toEqual(before);
  });

  it("an ordinary generation-checked write keeps a reserved cutover for its finalizer", () => {
    reservePendingCutover(root, NAME, 1, REQUEST, "b".repeat(64), URL);
    const reserved = read().pendingCutover;
    expect(reserved).toMatchObject({ ...REQUEST, phase: "reserved", expectedRecordGeneration: 1 });
    writeLocalRecord(root, { ...withoutPending(), port: 18090 }, 2);
    expect(read()).toMatchObject({ port: 18090, generation: 3 });
    expect(read().pendingCutover).toEqual(reserved);
    commitPendingCutover(root, nextRecord(), 3, RECEIPT);
    expect(read()).toMatchObject({ current: 2, generation: 4, managed: { containerId: "b".repeat(64), receipt: RECEIPT } });
    expect(read()).not.toHaveProperty("pendingCutover");
  });

  it("an ordinary write cannot plant or replace a pending cutover", () => {
    const forged = { ...REQUEST, phase: "reserved", expectedRecordGeneration: 1, candidateContainerId: "c".repeat(64), controlUrl: URL, previous: MANAGED };
    writeLocalRecord(root, { ...withoutPending(), pendingCutover: forged } as LocalDeploymentRecord, 1);
    expect(read()).not.toHaveProperty("pendingCutover");
    reservePendingCutover(root, NAME, 2, REQUEST, "b".repeat(64), URL);
    const reserved = read().pendingCutover;
    writeLocalRecord(root, { ...withoutPending(), pendingCutover: forged } as LocalDeploymentRecord, 3);
    expect(read().pendingCutover).toEqual(reserved);
  });
});
