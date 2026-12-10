// A boot that committed and then failed (or a run store observed above the record) moved the volume's admission generation:
// clearing its reservation keeps the record in step, so a later bootstrap never starts below the volume. Never lowered.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { consumePendingBootstrap, localRecordGeneration, readLocalRecord, reservePendingBootstrap, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "drift-fixture", ID = "c".repeat(64);
const RUNTIME = { deploymentId: NAME, revision: 1, runtimeId: "old-runtime", incarnation: "old-boot" };
const MANAGED = { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:19001",
  receipt: { phase: "active" as const, operationId: "bootstrap", runtime: RUNTIME, committedAdmissionGeneration: 4 } };
const SCRATCH = fileURLToPath(new globalThis.URL("../../.omega", import.meta.url));
type Fields = LocalDeploymentRecord & { admission?: { generation: number } };
let root: string;
const read = () => readLocalRecord(root, NAME)! as Fields;
const base = (): LocalDeploymentRecord => ({
  schema: "omega-local-deployment/1", name: NAME, prefix: "fixture", port: 18080, volume: "fixture-data", studio: true, current: 1,
  revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }]
} as LocalDeploymentRecord);

/** A record at admission 4 with a restore reserved at 4 and bound to a container id. */
function reservedRestore(): number {
  writeLocalRecord(root, { ...base(), managed: MANAGED } as LocalDeploymentRecord, 0);
  reservePendingBootstrap(root, read(), localRecordGeneration(read()), { revision: 1, expectedAdmissionGeneration: 4, controlPort: 19002 });
  reservePendingBootstrap(root, read(), localRecordGeneration(read()), { revision: 1, expectedAdmissionGeneration: 4, controlPort: 19002, candidateContainerId: ID });
  return localRecordGeneration(read());
}

beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "admission-drift-"));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("admission generation drift", () => {
  it("a dead restore boot that had committed generation 5 leaves the record at 5, not at the 4 it was reserved with", () => {
    const generation = reservedRestore();
    (consumePendingBootstrap as (...args: unknown[]) => void)(root, NAME, generation, undefined, ID, false, 5);
    expect(read()).not.toHaveProperty("pendingBootstrap");
    expect(read().admission?.generation).toBe(5);
  });

  it("an observed generation below the kept one never lowers it", () => {
    const generation = reservedRestore();
    (consumePendingBootstrap as (...args: unknown[]) => void)(root, NAME, generation, undefined, ID, false, 2);
    expect(read().admission?.generation).toBe(4);
  });

  it("an invalid observed generation is refused and leaves the reservation", () => {
    const generation = reservedRestore();
    expect(() => (consumePendingBootstrap as (...args: unknown[]) => void)(root, NAME, generation, undefined, ID, false, -1)).toThrow(/admission generation/i);
    expect(read()).toHaveProperty("pendingBootstrap");
  });
});
