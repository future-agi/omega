// The record half of a front-proxied same-port redeploy: the cutover reservation names the front target it intends to
// write, so a crash between the write and the commit can be converged from the record alone.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as records from "./local-record.js";
import { LocalDeployError, localNames, readLocalRecord, reservePendingCutover, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "front-target-fixture";
const OLD = { deploymentId: NAME, revision: 1, runtimeId: "old-runtime", incarnation: "old-boot" };
const CANDIDATE = { deploymentId: NAME, revision: 2, runtimeId: "new-runtime", incarnation: "new-boot" };
const REQUEST = { operationId: "front-one", runtime: CANDIDATE, expectedAdmissionGeneration: 7 };
const MANAGED = { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:19001",
  receipt: { phase: "active" as const, operationId: "bootstrap", runtime: OLD, committedAdmissionGeneration: 7 } };
const FRONT = { containerId: "c".repeat(64), network: localNames("fixture", NAME).network, generation: 1, targetRevision: 1 };
const STEP = { fromGeneration: 1, toGeneration: 2, fromRevision: 1, toRevision: 2 };
const FIRST = { fromGeneration: 0, toGeneration: 1, fromRevision: 1, toRevision: 2 };
const SCRATCH = fileURLToPath(new globalThis.URL("../../.omega", import.meta.url));
type Loose = LocalDeploymentRecord & { pendingCutover?: Record<string, unknown> };
type WithFront = (root: string, name: string, generation: number, request: typeof REQUEST, candidate: string, url: string, port: number | undefined, front: typeof STEP) => void;
type Mark = (root: string, name: string, generation: number, request: typeof REQUEST) => void;
let root: string;
const read = () => readLocalRecord(root, NAME)! as Loose;
const reserve = (front?: typeof STEP) => (reservePendingCutover as unknown as WithFront)(root, NAME, read().generation!, REQUEST, "b".repeat(64), "http://127.0.0.1:19002", 18081, front as never);

async function seed(front: boolean): Promise<void> {
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "front-target-"));
  writeLocalRecord(root, {
    schema: "omega-local-deployment/1", name: NAME, prefix: "fixture", port: 18080, volume: "fixture-data", studio: true, current: 1,
    revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }],
    managed: MANAGED, ...(front ? { front: FRONT } : {})
  } as LocalDeploymentRecord, 0);
}
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("a cutover reservation that carries a front target", () => {
  beforeEach(() => seed(true));

  it("records the intended front target with the reservation and reads it back", () => {
    reserve(STEP);
    expect(read().pendingCutover).toMatchObject({ phase: "reserved", frontTarget: STEP });
  });

  it("marks the retarget as written and keeps the rest of the reservation", () => {
    reserve(STEP);
    const before = read(), mark = (records as unknown as { markFrontRetargeted?: Mark }).markFrontRetargeted;
    expect(mark).toBeTypeOf("function");
    mark!(root, NAME, before.generation!, REQUEST);
    const after = read();
    expect(after.pendingCutover).toMatchObject({ phase: "retargeted", frontTarget: STEP, candidateContainerId: "b".repeat(64) });
    expect(after.generation).toBe(before.generation! + 1);
  });

  it("refuses a front target that does not step the generation by one", () => {
    expect(() => reserve({ ...STEP, toGeneration: 5 })).toThrow(LocalDeployError);
    expect(read().pendingCutover).toBeUndefined();
  });

  it("refuses a front target that starts from another front than the record names", () => {
    expect(() => reserve({ ...STEP, fromRevision: 9 })).toThrow(LocalDeployError);
    expect(() => reserve({ ...STEP, fromGeneration: 4, toGeneration: 5 })).toThrow(LocalDeployError);
  });

  it("refuses a front target whose new revision is not the reserved candidate", () => {
    expect(() => reserve({ ...STEP, toRevision: 3 })).toThrow(LocalDeployError);
  });

  it("refuses to lower the front generation on a later write", () => {
    const held = read();
    expect(() => writeLocalRecord(root, { ...held, front: { ...FRONT, generation: 0 } }, held.generation)).toThrow(LocalDeployError);
  });

  it("refuses a committed cutover whose record does not carry the new front", () => {
    reserve(STEP);
    const held = read(), next = { ...held, current: 2, port: 18081 } as Loose;
    delete next.pendingCutover;
    const receipt = { phase: "active" as const, operationId: REQUEST.operationId, runtime: CANDIDATE, committedAdmissionGeneration: 8 };
    expect(() => records.commitPendingCutover(root, next, held.generation!, receipt)).toThrow(LocalDeployError);
    expect(read().pendingCutover).toBeDefined();
  });

  it("commits when the front sits above the reserved generation, as after an earlier restore", () => {
    reserve(STEP);
    const held = read(), next = { ...held, current: 2, port: 18081, front: { ...FRONT, generation: 4, targetRevision: 2 } } as Loose;
    delete next.pendingCutover;
    const receipt = { phase: "active" as const, operationId: REQUEST.operationId, runtime: CANDIDATE, committedAdmissionGeneration: 8 };
    expect(() => records.commitPendingCutover(root, next, held.generation!, receipt)).not.toThrow();
    expect(read().front).toMatchObject({ generation: 4, targetRevision: 2 });
  });

  it("refuses a front that keeps its generation but names another revision", () => {
    const held = read();
    expect(() => writeLocalRecord(root, { ...held, front: { ...FRONT, targetRevision: 2 } }, held.generation)).toThrow(LocalDeployError);
  });

  it("refuses a reservation without a front target on a record that has a front", () => {
    expect(() => reserve()).toThrow(LocalDeployError);
    expect(read().pendingCutover).toBeUndefined();
  });

  it("releases a front reservation only with the front back on the previous revision, above the confirmed retarget", () => {
    reserve(STEP);
    records.markFrontRetargeted(root, NAME, read().generation!, REQUEST);
    const generation = read().generation!, id = "c".repeat(64);
    const abandon = records.abandonPendingCutover as unknown as (root: string, name: string, generation: number, request: typeof REQUEST, restart: undefined, front?: unknown) => void;
    for (const front of [undefined, { containerId: id, generation: 2, targetRevision: 1 }, { containerId: id, generation: 3, targetRevision: 2 }, { containerId: "front", generation: 3, targetRevision: 1 }]) {
      expect(() => abandon(root, NAME, generation, REQUEST, undefined, front)).toThrow(LocalDeployError);
      expect(read().pendingCutover).toMatchObject({ phase: "retargeted" });
    }
    abandon(root, NAME, generation, REQUEST, undefined, { containerId: id, generation: 3, targetRevision: 1 });
    expect(read().pendingCutover).toBeUndefined();
    expect(read().front).toMatchObject({ containerId: id, generation: 3, targetRevision: 1 });
  });

  it("refuses a corrupt front target when the record is read", async () => {
    reserve(STEP);
    const file = path.join(records.recordDirectory(root, NAME), "deployment.json");
    const raw = JSON.parse(await readFile(file, "utf8")) as Loose;
    for (const bad of [{ ...STEP, toGeneration: "2" }, { ...STEP, fromRevision: 0 }, { ...STEP, toRevision: 1 }, "front", null, []]) {
      await writeFile(file, JSON.stringify({ ...raw, pendingCutover: { ...raw.pendingCutover, frontTarget: bad } }));
      expect(() => readLocalRecord(root, NAME)).toThrow(LocalDeployError);
    }
    await writeFile(file, JSON.stringify({ ...raw, pendingCutover: { ...raw.pendingCutover, phase: "retargeted", frontTarget: undefined } }));
    expect(() => readLocalRecord(root, NAME)).toThrow(LocalDeployError);
  });
});

describe("a deployment created before fronts", () => {
  beforeEach(() => seed(false));

  it("reserves its first front as generation zero to one, with no front on the record yet", () => {
    reserve(FIRST as never);
    expect(read().pendingCutover).toMatchObject({ frontTarget: FIRST });
    expect(read().front).toBeUndefined();
  });

  it("refuses a first-front target when the record already has a front", async () => {
    await rm(root, { recursive: true, force: true });
    await seed(true);
    expect(() => reserve(FIRST as never)).toThrow(LocalDeployError);
  });

  it("reads a record whose pending cutover is null without a type error", async () => {
    const file = path.join(records.recordDirectory(root, NAME), "deployment.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), pendingCutover: null }));
    expect(() => readLocalRecord(root, NAME)).not.toThrow();
  });

  it("reads an old reservation without front fields unchanged", () => {
    reserve();
    expect(Object.keys(read().pendingCutover!)).not.toContain("frontTarget");
    expect(read().pendingCutover).toMatchObject({ phase: "reserved" });
  });
});
