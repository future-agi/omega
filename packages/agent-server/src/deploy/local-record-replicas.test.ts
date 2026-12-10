// A revision may run as N replica containers. The record keeps today's single-container fields as member 0 and lists
// the whole set only when there is more than one, so a one-replica record is byte-for-byte what it was before.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as records from "./local-record.js";
import { LocalDeployError, readLocalRecord, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "replica-fixture";
const OLD = { deploymentId: NAME, revision: 1, runtimeId: "old-runtime", incarnation: "old-boot" };
const CANDIDATE = { deploymentId: NAME, revision: 2, runtimeId: "new-runtime", incarnation: "new-boot" };
const REQUEST = { operationId: "replica-one", runtime: CANDIDATE, expectedAdmissionGeneration: 7 };
const ID = { a: "a".repeat(64), b: "b".repeat(64), d: "d".repeat(64), e: "e".repeat(64), f: "f".repeat(64) };
const MANAGED = { containerId: ID.a, controlUrl: "http://127.0.0.1:19001",
  receipt: { phase: "active" as const, operationId: "bootstrap", runtime: OLD, committedAdmissionGeneration: 7 } };
const REVISION = { revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" };
const THREE = [
  { member: 0, container: "fixture-r1", containerId: ID.a, port: 18080 },
  { member: 1, container: "fixture-r1-1", containerId: ID.d, port: 18082 },
  { member: 2, container: "fixture-r1-2", containerId: ID.e, port: 18083 }
];
const SCRATCH = fileURLToPath(new globalThis.URL("../../.omega", import.meta.url));
type Replica = { member: number; container: string; containerId?: string; port: number };
type Candidate = { member: number; containerId: string; port: number };
type Loose = LocalDeploymentRecord & Record<string, unknown>;
const api = records as unknown as {
  revisionReplicas?: (record: LocalDeploymentRecord, revision: LocalDeploymentRecord["revisions"][number]) => Replica[];
  revisionOf?: (container: string) => { revision: number; member: number } | undefined;
  reservePendingCutover: (root: string, name: string, generation: number, request: typeof REQUEST, candidate: string, url: string,
    port?: number, front?: unknown, candidates?: readonly Candidate[]) => void;
  reservePendingBootstrap: (root: string, next: LocalDeploymentRecord, generation: number, input: Record<string, unknown>) => void;
};
let roots: string[] = [];
let root: string;
const fresh = async () => {
  await mkdir(SCRATCH, { recursive: true });
  const made = await mkdtemp(path.join(SCRATCH, "replicas-"));
  roots.push(made);
  return made;
};
const base = (extra: Record<string, unknown> = {}, revision: Record<string, unknown> = {}) => ({
  schema: "omega-local-deployment/1", name: NAME, prefix: "fixture", port: 18080, volume: "fixture-data", studio: true, current: 1,
  revisions: [{ ...REVISION, ...revision }], managed: MANAGED, ...extra
}) as unknown as LocalDeploymentRecord;
const read = () => readLocalRecord(root, NAME)! as Loose;
const writeWith = (replicas: unknown) => writeLocalRecord(root, { ...read(), revisions: [{ ...REVISION, replicas }] } as unknown as LocalDeploymentRecord, read().generation);

beforeEach(async () => {
  root = await fresh();
  writeLocalRecord(root, base(), 0);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const made of roots) await rm(made, { recursive: true, force: true });
  roots = [];
});

describe("the replica set of a revision", () => {
  it("reads a record without replicas as one replica built from its container fields", () => {
    const record = read();
    expect(api.revisionReplicas).toBeTypeOf("function");
    expect(api.revisionReplicas!(record, record.revisions[0]!)).toEqual([{ member: 0, container: "fixture-r1", containerId: ID.a, port: 18080 }]);
    expect(Object.keys(record.revisions[0]!)).not.toContain("replicas");
  });

  it("round-trips an N = 3 replica set", () => {
    writeWith(THREE);
    const record = read();
    expect(record.revisions[0]!.replicas).toEqual(THREE);
    expect(api.revisionReplicas!(record, record.revisions[0]!)).toEqual(THREE);
  });

  it("writes N = 1 with exactly today's bytes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-02-02T00:00:00Z"));
    const other = await fresh();
    root = await fresh();
    writeLocalRecord(root, base(), 0);
    writeLocalRecord(other, base(), 0);
    writeLocalRecord(root, { ...read(), revisions: [{ ...REVISION, replicas: [THREE[0]] }] } as unknown as LocalDeploymentRecord, 1);
    writeLocalRecord(other, readLocalRecord(other, NAME)!, 1);
    const file = (at: string) => path.join(records.recordDirectory(at, NAME), "deployment.json");
    const [mine, today] = [await readFile(file(root), "utf8"), await readFile(file(other), "utf8")];
    expect(mine).not.toContain("replicas");
    expect(mine).toBe(today);
  });

  it("refuses duplicate container names, ids or ports", () => {
    const [zero, one, two] = THREE as [Replica, Replica, Replica];
    expect(() => writeWith([zero, one, { ...two, container: one.container }])).toThrow(LocalDeployError);
    expect(() => writeWith([zero, one, { ...two, containerId: ID.d }])).toThrow(LocalDeployError);
    expect(() => writeWith([zero, one, { ...two, port: 18082 }])).toThrow(LocalDeployError);
    expect(read().revisions[0]).not.toHaveProperty("replicas");
  });

  it("refuses members other than 0..N-1", () => {
    const [zero, one, two] = THREE as [Replica, Replica, Replica];
    expect(() => writeWith([zero, one, { ...two, member: 1 }])).toThrow(LocalDeployError);
    expect(() => writeWith([zero, one, { ...two, member: 3, container: "fixture-r1-3" }])).toThrow(LocalDeployError);
    expect(() => writeWith([{ ...zero, member: -1 }, one, two])).toThrow(LocalDeployError);
    expect(read().revisions[0]).not.toHaveProperty("replicas");
  });

  it("refuses N = 17 and an empty set", () => {
    const seventeen = Array.from({ length: 17 }, (_, member) => ({ member, container: member === 0 ? "fixture-r1" : `fixture-r1-${member}`,
      containerId: member === 0 ? ID.a : member.toString(16).padStart(64, "1"), port: 18080 + member * 2 }));
    expect(() => writeWith(seventeen)).toThrow(LocalDeployError);
    expect(() => writeWith(seventeen.slice(0, 16))).not.toThrow();
    expect(() => writeWith([])).toThrow(LocalDeployError);
  });

  it("refuses a set whose member 0 is not the revision's own container and port, or whose names do not follow it", () => {
    const [zero, one, two] = THREE as [Replica, Replica, Replica];
    expect(() => writeWith([{ ...zero, container: "fixture-r9" }, one, two])).toThrow(LocalDeployError);
    expect(() => writeWith([{ ...zero, port: 18090 }, one, two])).toThrow(LocalDeployError);
    expect(() => writeWith([zero, { ...one, container: "fixture-r1-x" }, two])).toThrow(LocalDeployError);
    expect(() => writeWith([zero, { ...one, containerId: "not-an-id" }, two])).toThrow(LocalDeployError);
  });

  it("refuses a corrupt replica set when the record is read", async () => {
    writeWith(THREE);
    const file = path.join(records.recordDirectory(root, NAME), "deployment.json");
    const raw = JSON.parse(await readFile(file, "utf8")) as Loose;
    const revisions = raw.revisions as Record<string, unknown>[];
    await writeFile(file, JSON.stringify({ ...raw, revisions: [{ ...revisions[0], replicas: [THREE[0], THREE[1], { ...THREE[2], port: 18082 }] }] }));
    expect(() => readLocalRecord(root, NAME)).toThrow(LocalDeployError);
  });
});

describe("cutovers and bootstraps of a replica set", () => {
  const CANDIDATES = [{ member: 0, containerId: ID.b, port: 18081 }, { member: 1, containerId: ID.f, port: 18084 }];
  const reserve = (candidates?: readonly Candidate[]) => api.reservePendingCutover(root, NAME, read().generation!, REQUEST, ID.b, "http://127.0.0.1:19002", 18081, undefined, candidates);

  it("carries the candidate set on the pending cutover, and nothing extra for one candidate", () => {
    reserve(CANDIDATES);
    expect(read().pendingCutover).toMatchObject({ candidateContainerId: ID.b, candidatePort: 18081, candidates: CANDIDATES });
  });

  it("writes a one-candidate cutover as today's reservation", () => {
    reserve([CANDIDATES[0]!]);
    expect(Object.keys(read().pendingCutover as object)).not.toContain("candidates");
  });

  it("refuses a candidate set that does not start from the reserved candidate or repeats a port", () => {
    expect(() => reserve([{ ...CANDIDATES[0]!, containerId: ID.f }, { ...CANDIDATES[1]!, containerId: ID.b }])).toThrow(LocalDeployError);
    expect(() => reserve([CANDIDATES[0]!, { ...CANDIDATES[1]!, port: 18081 }])).toThrow(LocalDeployError);
    expect(() => reserve([CANDIDATES[0]!, { ...CANDIDATES[1]!, member: 2 }])).toThrow(LocalDeployError);
    expect(read().pendingCutover).toBeUndefined();
  });

  it("commit retires all of the old N", () => {
    writeWith(THREE);
    reserve(CANDIDATES);
    const held = read(), next = { ...held, current: 2, revisions: [{ ...held.revisions[0]!, status: "replaced" },
      { ...REVISION, revision: 2, image: "fixture:r2", container: "fixture-r2", status: "live", port: 18081,
        replicas: [{ member: 0, container: "fixture-r2", containerId: ID.b, port: 18081 }, { member: 1, container: "fixture-r2-1", containerId: ID.f, port: 18084 }] }] } as Loose;
    delete next.pendingCutover;
    records.commitPendingCutover(root, next, held.generation!, { phase: "active", operationId: REQUEST.operationId, runtime: CANDIDATE, committedAdmissionGeneration: 8 });
    expect(read().retiring).toEqual({ revision: 1, containerId: ID.a, containerIds: [ID.a, ID.d, ID.e] });
    expect(read().managed).toMatchObject({ containerId: ID.b });
  });

  it("commit of a one-replica deployment retires exactly what it did before", () => {
    reserve();
    const held = read(), next = { ...held, current: 2, revisions: [{ ...held.revisions[0]!, status: "replaced" }, { ...REVISION, revision: 2, container: "fixture-r2", status: "live" }] } as Loose;
    delete next.pendingCutover;
    records.commitPendingCutover(root, next, held.generation!, { phase: "active", operationId: REQUEST.operationId, runtime: CANDIDATE, committedAdmissionGeneration: 8 });
    expect(read().retiring).toEqual({ revision: 1, containerId: ID.a });
  });

  it("carries the candidate set on the pending bootstrap once its containers are bound", async () => {
    root = await fresh();
    writeLocalRecord(root, base({ current: null, managed: undefined }), 0);
    const held = read(), input = { revision: 1, expectedAdmissionGeneration: 0, controlPort: 19001 };
    const set = [{ member: 0, containerId: ID.b, port: 18080 }, { member: 1, containerId: ID.f, port: 18084 }, { member: 2, containerId: ID.e, port: 18085 }];
    expect(() => api.reservePendingBootstrap(root, held, held.generation!, { ...input, candidates: set })).toThrow(LocalDeployError);
    expect(() => api.reservePendingBootstrap(root, held, held.generation!, { ...input, candidateContainerId: ID.f, candidates: set })).toThrow(LocalDeployError);
    expect(() => api.reservePendingBootstrap(root, held, held.generation!, { ...input, candidateContainerId: ID.b, candidates: [set[0], set[1], { ...set[2]!, containerId: ID.f }] })).toThrow(LocalDeployError);
    api.reservePendingBootstrap(root, held, held.generation!, { ...input, candidateContainerId: ID.b, candidates: set });
    expect(read().pendingBootstrap).toEqual({ ...input, candidateContainerId: ID.b, candidates: set });
  });

  it("refuses a legacy import of a record with more than one replica, and imports one replica as before", () => {
    const epoch = { deployment: NAME, daemon: "engine1", root: "data1", volume: "fixture-data", nonce: "nonce1", epoch: 1, floor: 0 };
    const one = Buffer.from(JSON.stringify(base()));
    expect(records.decodeLegacyRecord(one, epoch).ids).toEqual([ID.a]);
    expect(() => records.decodeLegacyRecord(Buffer.from(JSON.stringify(base({}, { replicas: THREE }))), epoch)).toThrow(LocalDeployError);
  });
});

describe("replica container names", () => {
  it("keeps member 0's name and suffixes the others", () => {
    const names = records.localNames("omega-deploy", "app") as unknown as { container: (revision: number, member?: number) => string };
    expect(names.container(12)).toBe("omega-deploy-app-r12");
    expect(names.container(12, 0)).toBe("omega-deploy-app-r12");
    expect(names.container(12, 2)).toBe("omega-deploy-app-r12-2");
  });

  it("revisionOf parses -r12 and -r12-2 and refuses -r12-x", () => {
    expect(api.revisionOf).toBeTypeOf("function");
    const of = api.revisionOf!;
    expect(of("omega-deploy-app-r12")).toEqual({ revision: 12, member: 0 });
    expect(of("omega-deploy-app-r12-2")).toEqual({ revision: 12, member: 2 });
    expect(of("omega-deploy-app-r12-x")).toBeUndefined();
    // A deployment whose own name looks like a revision still parses from the end.
    expect(of("omega-deploy-app-r3-r12-2")).toEqual({ revision: 12, member: 2 });
    expect(of("omega-deploy-app-r3-r12")).toEqual({ revision: 12, member: 0 });
    for (const other of ["omega-deploy-app-r12-0", "omega-deploy-app-r012", "omega-deploy-app-r12-release", "omega-deploy-app-data", "omega-deploy-app-front"]) {
      expect(of(other)).toBeUndefined();
    }
  });
});
