/**
 * Host resource readings in the managed-sandbox meter (sandbox plan W0-CORE: CPU-seconds and
 * GiB-seconds in the metering delta). Runs against the REAL local provider, a REAL artifact store,
 * REAL JSONL and SQLite state, with restarts rebuilt from the same disk.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import { createLocalSandboxProvider, type SandboxProvider } from "../../harness-os-sandbox.js";
import {
  createManagedSandbox,
  createManagedSandboxMeterStore,
  createManagedSandboxSqliteStateStore,
  foldManagedSandboxUsage,
  isManagedSandboxUsageDelta,
  managedSandboxResourceEventId,
  ManagedSandboxError,
  type ManagedSandbox,
  type ManagedSandboxUsageDelta
} from "./index.js";

const NODE = process.execPath;
const AT = "2026-10-19T10:00:00.000Z";
const require = createRequire(import.meta.url);

/** The stored resource keys of one tenant, read straight from the SQLite file. */
function sqliteResourceEventIds(databasePath: string, tenantId: string): string[] {
  const { DatabaseSync } = require("node:sqlite") as {
    readonly DatabaseSync: new (file: string) => { prepare(sql: string): { all(...args: unknown[]): unknown[] }; close(): void };
  };
  const db = new DatabaseSync(databasePath);
  try {
    return (db.prepare("SELECT event_id, payload_json FROM omega_managed_sandbox_meter_deltas WHERE tenant_id = ?").all(tenantId) as {
      readonly event_id: string | null;
      readonly payload_json: string;
    }[])
      .filter((row) => (JSON.parse(row.payload_json) as { kind?: string }).kind === "resource")
      .map((row) => String(row.event_id));
  } finally {
    db.close();
  }
}

function reading(cpuSeconds: number, memoryGiBSeconds: number, extra: Partial<ManagedSandboxUsageDelta> = {}): ManagedSandboxUsageDelta {
  return { id: "s1", kind: "resource", wallMs: 0, outputBytes: 0, cpuSeconds, memoryGiBSeconds, at: AT, ...extra };
}

function execDelta(extra: Partial<ManagedSandboxUsageDelta> = {}): ManagedSandboxUsageDelta {
  return { id: "s1", wallMs: 12, outputBytes: 3, at: AT, ...extra };
}

describe("managed sandbox meter: resource readings", () => {
  let baseDir: string;
  let artifactRoot: string;
  let managedRoot: string;
  let provider: SandboxProvider;
  let artifacts: ArtifactFS;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-meter-base-"));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-meter-art-"));
    managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-meter-root-"));
    provider = createLocalSandboxProvider({ baseDir });
    artifacts = createArtifactFs({ root: artifactRoot });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
    await rm(managedRoot, { recursive: true, force: true });
  });

  it("validates the kind boundaries so CPU and memory are only ever on a resource delta", () => {
    expect(isManagedSandboxUsageDelta(reading(1.5, 0.25))).toBe(true);
    expect(isManagedSandboxUsageDelta(reading(0, 0))).toBe(true);
    // A resource delta never carries exec or service dimensions.
    expect(isManagedSandboxUsageDelta(reading(1, 1, { wallMs: 5 }))).toBe(false);
    expect(isManagedSandboxUsageDelta(reading(1, 1, { outputBytes: 1 }))).toBe(false);
    expect(isManagedSandboxUsageDelta(reading(1, 1, { serviceWallMs: 1 }))).toBe(false);
    // Both readings are required, finite and non-negative.
    expect(isManagedSandboxUsageDelta({ ...reading(1, 1), cpuSeconds: undefined })).toBe(false);
    expect(isManagedSandboxUsageDelta(reading(-1, 1))).toBe(false);
    expect(isManagedSandboxUsageDelta(reading(1, Number.NaN))).toBe(false);
    expect(isManagedSandboxUsageDelta(reading(Number.POSITIVE_INFINITY, 1))).toBe(false);
    // Exec and service deltas never carry them (no double counting), legacy lines stay valid.
    expect(isManagedSandboxUsageDelta(execDelta())).toBe(true);
    expect(isManagedSandboxUsageDelta(execDelta({ cpuSeconds: 1 }))).toBe(false);
    expect(isManagedSandboxUsageDelta(execDelta({ kind: "exec", memoryGiBSeconds: 1 }))).toBe(false);
    expect(
      isManagedSandboxUsageDelta({ id: "s1", kind: "service", wallMs: 0, outputBytes: 0, serviceWallMs: 9, cpuSeconds: 1, at: AT })
    ).toBe(false);
    expect(isManagedSandboxUsageDelta({ ...reading(1, 1), kind: "gpu" })).toBe(false);
  });

  it("folds readings into their own dimensions without bumping counts or the activity clock", () => {
    let meter = foldManagedSandboxUsage(undefined, execDelta({ at: "2026-10-19T09:00:00.000Z" }));
    expect(meter).toEqual({ execCount: 1, wallMs: 12, outputBytes: 3, serviceWallMs: 0, serviceCount: 0, updatedAt: "2026-10-19T09:00:00.000Z" });
    meter = foldManagedSandboxUsage(meter, reading(2.5, 0.5, { at: "2026-10-19T09:05:00.000Z" }));
    meter = foldManagedSandboxUsage(meter, reading(0.5, 1.5, { at: "2026-10-19T09:04:00.000Z" }));
    expect(meter).toEqual({
      execCount: 1,
      wallMs: 12,
      outputBytes: 3,
      serviceWallMs: 0,
      serviceCount: 0,
      updatedAt: "2026-10-19T09:00:00.000Z",
      cpuSeconds: 3,
      memoryGiBSeconds: 2,
      resourceSampleCount: 2,
      resourceUpdatedAt: "2026-10-19T09:05:00.000Z"
    });
    expect(() => foldManagedSandboxUsage({ ...meter, cpuSeconds: Number.MAX_VALUE }, reading(Number.MAX_VALUE, 0))).toThrow(
      /cpuSeconds overflowed/
    );
  });

  it("folds the same deltas identically in the JSONL and SQLite backends, across restart and replay", () => {
    const deltas: ManagedSandboxUsageDelta[] = [
      execDelta(),
      reading(1.25, 0.5, { eventId: "r-1" }),
      { id: "s1", kind: "service", wallMs: 0, outputBytes: 0, serviceWallMs: 40, at: AT },
      reading(1.25, 0.5, { eventId: "r-1" }), // a retried reading: folds once
      reading(0.75, 1.5, { eventId: "r-2" })
    ];
    const jsonl = createManagedSandboxMeterStore({ rootDir: managedRoot });
    const sqlitePath = path.join(managedRoot, "state.sqlite");
    const sqlite = createManagedSandboxSqliteStateStore({ databasePath: sqlitePath });
    for (const delta of deltas) {
      jsonl.accrue(delta);
      sqlite.meter.accrue(delta);
    }
    const expected = {
      execCount: 1,
      wallMs: 12,
      outputBytes: 3,
      serviceWallMs: 40,
      serviceCount: 1,
      updatedAt: AT,
      cpuSeconds: 2,
      memoryGiBSeconds: 2,
      resourceSampleCount: 2,
      resourceUpdatedAt: AT
    };
    expect(jsonl.report("s1")).toEqual(expected);
    expect(sqlite.meter.report("s1")).toEqual(expected);
    sqlite.close?.();

    // Restart both from disk: the resource kind and its idempotency survive a replay.
    const jsonlAgain = createManagedSandboxMeterStore({ rootDir: managedRoot });
    const sqliteAgain = createManagedSandboxSqliteStateStore({ databasePath: sqlitePath });
    jsonlAgain.accrue(reading(1.25, 0.5, { eventId: "r-1" }));
    sqliteAgain.meter.accrue(reading(1.25, 0.5, { eventId: "r-1" }));
    expect(jsonlAgain.report("s1")).toEqual(expected);
    expect(sqliteAgain.meter.report("s1")).toEqual(expected);
    // A meter that never had a reading keeps its original five-field shape in both backends.
    expect(jsonlAgain.report("other")).toEqual({ execCount: 0, wallMs: 0, outputBytes: 0, serviceWallMs: 0, serviceCount: 0 });
    expect(sqliteAgain.meter.report("other")).toEqual({ execCount: 0, wallMs: 0, outputBytes: 0, serviceWallMs: 0, serviceCount: 0 });
    sqliteAgain.close?.();
  });

  it("meterResources charges a known sandbox durably, per tenant, in every state", async () => {
    const now = (): string => "2026-10-19T10:30:00.000Z";
    const tenantA = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, tenantId: "tenant-a", nowIso: now });
    const tenantB = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, tenantId: "tenant-b", nowIso: now });
    await tenantA.allocate({ id: "shared" });
    await tenantB.allocate({ id: "shared" });
    await tenantA.exec("shared", { command: NODE, args: ["-e", "process.stdout.write('a')"] });

    const after = tenantA.meterResources("shared", { cpuSeconds: 3.4, memoryGiBSeconds: 54, eventId: "sample-1" });
    expect(after).toMatchObject({ execCount: 1, cpuSeconds: 3.4, memoryGiBSeconds: 54, resourceSampleCount: 1 });
    // The same retried reading folds once.
    expect(tenantA.meterResources("shared", { cpuSeconds: 3.4, memoryGiBSeconds: 54, eventId: "sample-1" }).cpuSeconds).toBe(3.4);
    // Tenant B's sandbox with the SAME id is untouched.
    expect(tenantB.report("shared")).toEqual({ execCount: 0, wallMs: 0, outputBytes: 0, serviceWallMs: 0, serviceCount: 0 });

    // Hibernated and destroyed sandboxes still take a final reading (usage is real after the fact).
    await tenantA.hibernate("shared");
    tenantA.meterResources("shared", { cpuSeconds: 0.6, memoryGiBSeconds: 6, eventId: "sample-2" });
    await tenantA.destroy("shared");
    tenantA.meterResources("shared", { cpuSeconds: 0, memoryGiBSeconds: 1, eventId: "sample-3", at: "2026-10-19T11:00:00.000Z" });

    const restarted = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts: createArtifactFs({ root: artifactRoot }),
      rootDir: managedRoot,
      tenantId: "tenant-a",
      nowIso: now
    });
    expect(restarted.report("shared")).toMatchObject({
      execCount: 1,
      cpuSeconds: 4,
      memoryGiBSeconds: 61,
      resourceSampleCount: 3,
      resourceUpdatedAt: "2026-10-19T11:00:00.000Z"
    });
    const lines = readFileSync(path.join(managedRoot, "meter.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.filter((line) => line.kind === "resource" && line.tenantId === "tenant-a")).toHaveLength(3);
    expect(lines.some((line) => line.kind === "resource" && line.tenantId === "tenant-b")).toBe(false);
  });

  it("charges every sandbox that sends the same reading key, and still folds a retry once, in JSONL and SQLite across restart", async () => {
    const jsonlRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-meter-jsonl-"));
    const sqlitePath = path.join(managedRoot, "state.sqlite");
    const open = (backend: "jsonl" | "sqlite"): ManagedSandbox =>
      createManagedSandbox({
        provider,
        artifacts,
        tenantId: "tenant-a",
        ...(backend === "jsonl"
          ? { rootDir: jsonlRoot }
          : { stateStore: createManagedSandboxSqliteStateStore({ databasePath: sqlitePath, tenantId: "tenant-a" }) })
      });
    const one = { cpuSeconds: 3, memoryGiBSeconds: 1, resourceSampleCount: 1 };
    const two = { cpuSeconds: 5, memoryGiBSeconds: 2, resourceSampleCount: 1 };
    try {
      for (const backend of ["jsonl", "sqlite"] as const) {
        const managed = open(backend);
        await managed.allocate({ id: "sbx-one" });
        await managed.allocate({ id: "sbx-two" });
        // A sampler that names its readings per tick sends the same key for every sandbox it reads.
        expect(managed.meterResources("sbx-one", { cpuSeconds: 3, memoryGiBSeconds: 1, eventId: "tick-1" })).toMatchObject(one);
        expect(managed.meterResources("sbx-two", { cpuSeconds: 5, memoryGiBSeconds: 2, eventId: "tick-1" })).toMatchObject(two);
        // A retry of either reading still folds once.
        expect(managed.meterResources("sbx-two", { cpuSeconds: 5, memoryGiBSeconds: 2, eventId: "tick-1" })).toMatchObject(two);
        expect(managed.meterResources("sbx-one", { cpuSeconds: 3, memoryGiBSeconds: 1, eventId: "tick-1" })).toMatchObject(one);
        managed.close?.();

        // Restart from disk: the retries still fold once, and the next tick charges both again.
        const reopened = open(backend);
        expect(reopened.meterResources("sbx-one", { cpuSeconds: 3, memoryGiBSeconds: 1, eventId: "tick-1" })).toMatchObject(one);
        expect(reopened.meterResources("sbx-two", { cpuSeconds: 5, memoryGiBSeconds: 2, eventId: "tick-1" })).toMatchObject(two);
        reopened.meterResources("sbx-one", { cpuSeconds: 1, memoryGiBSeconds: 1, eventId: "tick-2" });
        reopened.meterResources("sbx-two", { cpuSeconds: 1, memoryGiBSeconds: 1, eventId: "tick-2" });
        expect(reopened.report("sbx-one")).toMatchObject({ cpuSeconds: 4, memoryGiBSeconds: 2, resourceSampleCount: 2 });
        expect(reopened.report("sbx-two")).toMatchObject({ cpuSeconds: 6, memoryGiBSeconds: 3, resourceSampleCount: 2 });
        reopened.close?.();
      }

      // What is stored is the per-sandbox key, never the caller's raw key: four readings, four keys.
      const expectedKeys = ["sbx-one", "sbx-two"]
        .flatMap((id) => ["tick-1", "tick-2"].map((key) => managedSandboxResourceEventId("tenant-a", id, key)))
        .sort();
      const jsonlKeys = readFileSync(path.join(jsonlRoot, "meter.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { kind?: string; eventId?: string })
        .filter((line) => line.kind === "resource")
        .map((line) => String(line.eventId))
        .sort();
      expect(jsonlKeys).toEqual(expectedKeys);
      expect(sqliteResourceEventIds(sqlitePath, "tenant-a").sort()).toEqual(expectedKeys);
      expect(new Set(expectedKeys).size).toBe(4);
      expect(expectedKeys).not.toContain("tick-1");
    } finally {
      await rm(jsonlRoot, { recursive: true, force: true });
    }
  });

  it("refuses a reading that would overflow the meter as invalid_options, persisting nothing, while a charged retry still folds", async () => {
    const managed = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, tenantId: "tenant-a" });
    await managed.allocate({ id: "big" });
    const refusal = (fn: () => unknown): unknown => {
      try {
        fn();
        return undefined;
      } catch (error) {
        return error;
      }
    };
    // A first reading past the meter's exact range is refused outright.
    expect(refusal(() => managed.meterResources("big", { cpuSeconds: 2 ** 53, memoryGiBSeconds: 0, eventId: "too-big" }))).toMatchObject({
      code: "invalid_options",
      cause: { code: "corrupt_state" }
    });
    expect(managed.report("big")).toEqual({ execCount: 0, wallMs: 0, outputBytes: 0, serviceWallMs: 0, serviceCount: 0 });

    managed.meterResources("big", { cpuSeconds: 0.5, memoryGiBSeconds: 0, eventId: "base" });
    const charged = managed.meterResources("big", { cpuSeconds: 1e308, memoryGiBSeconds: 0, eventId: "huge-1" });
    expect(charged).toMatchObject({ cpuSeconds: 1e308, resourceSampleCount: 2 });
    // The SAME reading retried is already charged: it folds once and returns the meter, never an error.
    expect(managed.meterResources("big", { cpuSeconds: 1e308, memoryGiBSeconds: 0, eventId: "huge-1" })).toEqual(charged);
    // A NEW reading whose sum would overflow is the caller's input, refused before anything is written.
    const refused = refusal(() => managed.meterResources("big", { cpuSeconds: 1e308, memoryGiBSeconds: 0, eventId: "huge-2" }));
    expect(refused).toBeInstanceOf(ManagedSandboxError);
    expect(refused).toMatchObject({ code: "invalid_options", cause: { code: "corrupt_state" } });
    expect(managed.report("big")).toEqual(charged);
    const lines = readFileSync(path.join(managedRoot, "meter.jsonl"), "utf8").trim().split("\n");
    expect(lines.filter((line) => (JSON.parse(line) as { kind?: string }).kind === "resource")).toHaveLength(2);
    managed.close?.();
    // The meter reopens cleanly from what was persisted.
    const reopened = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, tenantId: "tenant-a" });
    expect(reopened.report("big")).toEqual(charged);
  });

  it("refuses unknown ids and malformed readings before anything is persisted", async () => {
    const managed = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, tenantId: "tenant-a" });
    await managed.allocate({ id: "s1" });
    const code = (fn: () => unknown): string | undefined => {
      try {
        fn();
        return undefined;
      } catch (error) {
        return error instanceof ManagedSandboxError ? error.code : "untyped";
      }
    };
    expect(code(() => managed.meterResources("ghost", { cpuSeconds: 1, memoryGiBSeconds: 1 }))).toBe("not_found");
    expect(code(() => managed.meterResources("s1", { cpuSeconds: -1, memoryGiBSeconds: 1 }))).toBe("invalid_options");
    expect(code(() => managed.meterResources("s1", { cpuSeconds: 1, memoryGiBSeconds: Number.NaN }))).toBe("invalid_options");
    expect(code(() => managed.meterResources("s1", { cpuSeconds: 1, memoryGiBSeconds: 1, at: "yesterday" }))).toBe("invalid_options");
    expect(code(() => managed.meterResources("s1", { cpuSeconds: 1, memoryGiBSeconds: 1, eventId: " padded" }))).toBe(
      "invalid_options"
    );
    expect(code(() => managed.meterResources("s1", null as never))).toBe("invalid_options");
    expect(managed.report("s1")).toEqual({ execCount: 0, wallMs: 0, outputBytes: 0, serviceWallMs: 0, serviceCount: 0 });
  });

  it("a sandbox read every minute still goes idle: a reading is not activity", async () => {
    let epoch = Date.parse("2026-10-19T08:00:00.000Z");
    const now = (): string => new Date(epoch).toISOString();
    const managed = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, nowIso: now });
    await managed.allocate({ id: "sampled", spec: { files: { "a.txt": "A" } } });
    for (let minute = 1; minute <= 10; minute += 1) {
      epoch += 60_000;
      managed.meterResources("sampled", { cpuSeconds: 0.01, memoryGiBSeconds: 3, eventId: `m-${minute}` });
    }
    const report = await managed.sweepIdle({ idleAfterMs: 5 * 60_000, now: now() });
    expect(report.hibernated).toEqual(["sampled"]);
    expect(managed.report("sampled")).toMatchObject({ resourceSampleCount: 10 });
    expect(managed.report("sampled").updatedAt).toBeUndefined();
  });
});
