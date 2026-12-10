/**
 * The SQLite managed-sandbox state store against REAL database files: persistence across a reopen,
 * meter event de-duplication that survives a restart, tenant isolation, and every corrupt-row refusal,
 * produced by tampering with the file through a second real connection.
 */
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createManagedSandboxSqliteStateStore } from "./sqlite-state-store.js";
import {
  ManagedSandboxError,
  OMEGA_MANAGED_SANDBOX_PROTOCOL,
  type ManagedSandboxRecord,
  type ManagedSandboxStateStore
} from "./types.js";
import { OMEGA_MANAGED_SANDBOX_SERVICE_PROTOCOL, type ManagedServiceIntent } from "./service-intent.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (file: string) => { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): unknown; all(...p: unknown[]): unknown[] }; close(): void };
};

const NOW = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-01T00:05:00.000Z";
const WORKSPACE = { id: "ws-1", rootDir: "/tmp/ws-1", providerId: "local", createdAt: NOW };

function record(overrides: Partial<ManagedSandboxRecord> = {}): ManagedSandboxRecord {
  return {
    protocol: OMEGA_MANAGED_SANDBOX_PROTOCOL,
    id: "sb-1",
    state: "active",
    providerKind: "local",
    createdAt: NOW,
    updatedAt: NOW,
    generation: 1,
    workspace: WORKSPACE,
    ...overrides
  } as ManagedSandboxRecord;
}

function intent(overrides: Partial<ManagedServiceIntent> = {}): ManagedServiceIntent {
  return {
    protocol: OMEGA_MANAGED_SANDBOX_SERVICE_PROTOCOL,
    sandboxId: "sb-1",
    serviceId: "web",
    command: "node",
    argv: ["server.js"],
    ports: [{ containerPort: 8080 }],
    status: "stopped",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  } as ManagedServiceIntent;
}

let dir: string;
let file: string;
const open: ManagedSandboxStateStore[] = [];
const track = (store: ManagedSandboxStateStore): ManagedSandboxStateStore => {
  open.push(store);
  return store;
};
const openStore = (tenantId?: string): ManagedSandboxStateStore =>
  track(createManagedSandboxSqliteStateStore({ databasePath: file, ...(tenantId === undefined ? {} : { tenantId }) }));
const raw = <T>(fn: (db: InstanceType<typeof DatabaseSync>) => T): T => {
  const db = new DatabaseSync(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-managed-sqlite-"));
  file = path.join(dir, "nested", "state.sqlite");
});
afterEach(async () => {
  for (const store of open.splice(0)) store.close?.();
  await rm(dir, { recursive: true, force: true });
});

describe("records", () => {
  it("creates the parent directory, persists across reopen, and lists in id order", () => {
    const store = openStore();
    store.registry.upsert(record({ id: "sb-b" }));
    store.registry.upsert(record({ id: "sb-a" }));
    store.registry.upsert(record({ id: "sb-a", updatedAt: LATER, generation: 2 }));
    store.close?.();

    const reopened = openStore();
    expect(reopened.registry.list().map((item) => item.id)).toEqual(["sb-a", "sb-b"]);
    expect(reopened.registry.get("sb-a")).toMatchObject({ generation: 2, updatedAt: LATER });
    expect(reopened.registry.get("missing")).toBeUndefined();
  });

  it("refuses to persist a malformed record or one for another tenant, writing nothing", () => {
    const store = openStore("tenant-a");
    expect(() => store.registry.upsert({ ...record(), state: "weird" } as never)).toThrow(/malformed managed-sandbox record/);
    expect(() => store.registry.upsert(record({ tenantId: "tenant-b" }))).toThrow(/tenant 'tenant-b' in tenant 'tenant-a'/);
    expect(raw((db) => db.prepare("SELECT COUNT(*) AS n FROM omega_managed_sandbox_records").all())).toEqual([{ n: 0 }]);
  });

  it("compacts a cleanup confirmation into the transition row instead of appending", () => {
    const store = openStore();
    store.registry.upsert(record({ state: "hibernated", workspace: undefined, pendingCleanup: WORKSPACE, cleanupError: "busy" }));
    store.registry.upsert(record({ state: "hibernated", workspace: undefined, updatedAt: LATER }));
    expect(raw((db) => db.prepare("SELECT COUNT(*) AS n FROM omega_managed_sandbox_records").all())).toEqual([{ n: 1 }]);
    store.close?.();
    const reopened = openStore();
    expect(reopened.registry.get("sb-1")).toMatchObject({ state: "hibernated", updatedAt: LATER });
    expect(reopened.registry.get("sb-1")?.pendingCleanup).toBeUndefined();
  });

  it("keeps tenants apart in one database file", () => {
    const a = openStore("tenant-a");
    a.registry.upsert(record({ tenantId: "tenant-a" }));
    a.close?.();
    expect(openStore("tenant-b").registry.list()).toEqual([]);
    expect(openStore("tenant-a").registry.list()).toHaveLength(1);
  });
});

describe("meter", () => {
  const exec = (over: Record<string, unknown> = {}) => ({ id: "sb-1", wallMs: 120, outputBytes: 10, at: NOW, ...over });

  it("folds exec and service deltas into separate dimensions and survives a reopen", () => {
    const store = openStore();
    store.meter.accrue(exec());
    store.meter.accrue(exec({ wallMs: 80, outputBytes: 5, at: LATER }));
    store.meter.accrue({ id: "sb-1", kind: "service", wallMs: 0, outputBytes: 0, serviceWallMs: 4000, at: NOW });
    expect(store.meter.report("sb-1")).toEqual({ execCount: 2, wallMs: 200, outputBytes: 15, serviceWallMs: 4000, serviceCount: 1, updatedAt: LATER });
    expect(store.meter.report("never")).toEqual({ execCount: 0, wallMs: 0, outputBytes: 0, serviceWallMs: 0, serviceCount: 0 });
    store.close?.();
    expect(openStore().meter.report("sb-1")).toMatchObject({ execCount: 2, wallMs: 200, serviceCount: 1 });
  });

  it("charges an event id once, in the live process and after a restart", () => {
    const store = openStore();
    store.meter.accrue(exec({ eventId: "evt-1" }));
    store.meter.accrue(exec({ eventId: "evt-1" }));
    expect(store.meter.report("sb-1").execCount).toBe(1);
    store.close?.();
    const reopened = openStore();
    reopened.meter.accrue(exec({ eventId: "evt-1" }));
    reopened.meter.accrue(exec({ eventId: "evt-2" }));
    expect(reopened.meter.report("sb-1").execCount).toBe(2);
    expect(raw((db) => db.prepare("SELECT COUNT(*) AS n FROM omega_managed_sandbox_meter_deltas").all())).toEqual([{ n: 2 }]);
  });

  it("does not double-charge when another writer already recorded the event (conflict ignored)", () => {
    const store = openStore();
    raw((db) =>
      db.prepare("INSERT INTO omega_managed_sandbox_meter_deltas (tenant_id, sandbox_id, event_id, wall_ms, output_bytes, charged_at, payload_json) VALUES (?,?,?,?,?,?,?)")
        .run("local", "sb-1", "evt-x", 120, 10, NOW, JSON.stringify(exec({ eventId: "evt-x" })))
    );
    store.meter.accrue(exec({ eventId: "evt-x" }));
    expect(store.meter.report("sb-1").execCount).toBe(0); // not folded in this process: the row is the other writer's
    expect(raw((db) => db.prepare("SELECT COUNT(*) AS n FROM omega_managed_sandbox_meter_deltas").all())).toEqual([{ n: 1 }]);
  });

  it("refuses an invalid usage delta and a delta for another tenant", () => {
    const store = openStore("tenant-a");
    for (const bad of [exec({ wallMs: -1 }), exec({ outputBytes: 1.5 }), exec({ at: "not a time" }), { ...exec(), id: "" }]) {
      expect(() => store.meter.accrue(bad as never), JSON.stringify(bad)).toThrow(/malformed managed-sandbox meter delta/);
    }
    expect(() => store.meter.accrue(exec({ tenantId: "tenant-b" }))).toThrow(/tenant 'tenant-b' in tenant 'tenant-a'/);
    expect(raw((db) => db.prepare("SELECT COUNT(*) AS n FROM omega_managed_sandbox_meter_deltas").all())).toEqual([{ n: 0 }]);
  });

  it("refuses a charge that would overflow a counter, and leaves the meter and the file untouched", () => {
    const store = openStore();
    store.meter.accrue(exec({ wallMs: Number.MAX_SAFE_INTEGER }));
    expect(() => store.meter.accrue(exec({ wallMs: Number.MAX_SAFE_INTEGER }))).toThrow(/wallMs overflowed/);
    expect(store.meter.report("sb-1").wallMs).toBe(Number.MAX_SAFE_INTEGER);
    expect(raw((db) => db.prepare("SELECT COUNT(*) AS n FROM omega_managed_sandbox_meter_deltas").all())).toEqual([{ n: 1 }]);
  });
});

describe("service intents", () => {
  it("persists, folds last-write-wins per service, and lists a sandbox's services in id order", () => {
    const store = openStore() as ManagedSandboxStateStore & { serviceIntents: NonNullable<ManagedSandboxStateStore["serviceIntents"]> };
    store.serviceIntents.upsert(intent({ serviceId: "web" }));
    store.serviceIntents.upsert(intent({ serviceId: "api" }));
    store.serviceIntents.upsert(intent({ serviceId: "web", status: "suspended", updatedAt: LATER }));
    expect(() => store.serviceIntents.upsert({ ...intent(), command: " " } as never)).toThrow(/malformed managed-sandbox service intent/);
    expect(() => store.serviceIntents.upsert(intent({ tenantId: "other" }))).toThrow(/tenant/);
    store.close?.();
    const reopened = openStore() as typeof store;
    expect(reopened.serviceIntents.listForSandbox("sb-1").map((item) => `${item.serviceId}:${item.status}`)).toEqual(["api:stopped", "web:suspended"]);
    expect(reopened.serviceIntents.get("sb-1", "nope")).toBeUndefined();
    expect(reopened.serviceIntents.listForSandbox("other")).toEqual([]);
  });
});

describe("corrupt files refuse to open, naming the row", () => {
  it.each([
    ["a record that is not JSON", "omega_managed_sandbox_records", "{not json", /corrupt record row at index 0: payload is not valid JSON/],
    ["a record that is not a record", "omega_managed_sandbox_records", JSON.stringify({ hello: 1 }), /corrupt record row at index 0: payload is not a well-formed ManagedSandboxRecord/],
    ["a meter delta that is not JSON", "omega_managed_sandbox_meter_deltas", "][", /corrupt meter delta row at index 0: payload is not valid JSON/],
    ["a meter delta with a negative wall time", "omega_managed_sandbox_meter_deltas", JSON.stringify({ id: "sb-1", wallMs: -5, outputBytes: 1, at: NOW }), /well-formed ManagedSandboxUsageDelta/],
    ["a service intent that is not an intent", "omega_managed_sandbox_service_intents", JSON.stringify({ sandboxId: "x" }), /well-formed ManagedServiceIntent/],
    ["a service intent that is not JSON", "omega_managed_sandbox_service_intents", "nope", /corrupt service intent row at index 0: payload is not valid JSON/]
  ])("%s", (_name, table, payload, message) => {
    openStore().close?.();
    raw((db) => {
      if (table === "omega_managed_sandbox_records") {
        db.prepare("INSERT INTO omega_managed_sandbox_records (tenant_id, sandbox_id, state, provider_kind, created_at, updated_at, generation, payload_json) VALUES (?,?,?,?,?,?,?,?)").run("local", "sb-1", "active", "local", NOW, NOW, 1, payload);
      } else if (table === "omega_managed_sandbox_meter_deltas") {
        db.prepare("INSERT INTO omega_managed_sandbox_meter_deltas (tenant_id, sandbox_id, wall_ms, output_bytes, charged_at, payload_json) VALUES (?,?,?,?,?,?)").run("local", "sb-1", 1, 1, NOW, payload);
      } else {
        db.prepare("INSERT INTO omega_managed_sandbox_service_intents (tenant_id, sandbox_id, service_id, status, created_at, updated_at, payload_json) VALUES (?,?,?,?,?,?,?)").run("local", "sb-1", "web", "stopped", NOW, NOW, payload);
      }
    });
    expect(() => openStore()).toThrow(ManagedSandboxError);
    expect(() => openStore()).toThrow(message);
  });

  it("refuses a row whose tenant column disagrees with its payload identity", () => {
    openStore().close?.();
    raw((db) =>
      db.prepare("INSERT INTO omega_managed_sandbox_records (tenant_id, sandbox_id, state, provider_kind, created_at, updated_at, generation, payload_json) VALUES (?,?,?,?,?,?,?,?)")
        .run("local", "sb-1", "active", "local", NOW, NOW, 1, JSON.stringify(record({ tenantId: "someone-else" })))
    );
    expect(() => openStore()).toThrow(/tenant column and payload identity disagree/);
  });

  it("upgrades a legacy database that predates the tenant and event columns without losing its rows", async () => {
    await mkdir(path.dirname(file), { recursive: true });
    raw((db) => {
      db.exec(`CREATE TABLE omega_managed_sandbox_records (row_seq INTEGER PRIMARY KEY AUTOINCREMENT, sandbox_id TEXT NOT NULL, state TEXT NOT NULL, provider_kind TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, generation INTEGER NOT NULL, label TEXT, snapshot_ref_id TEXT, workspace_id TEXT, payload_json TEXT NOT NULL) STRICT;
        CREATE TABLE omega_managed_sandbox_meter_deltas (delta_seq INTEGER PRIMARY KEY AUTOINCREMENT, sandbox_id TEXT NOT NULL, wall_ms REAL NOT NULL, output_bytes INTEGER NOT NULL, charged_at TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT;
        CREATE TABLE omega_managed_sandbox_service_intents (intent_seq INTEGER PRIMARY KEY AUTOINCREMENT, sandbox_id TEXT NOT NULL, service_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT;`);
      db.prepare("INSERT INTO omega_managed_sandbox_records (sandbox_id, state, provider_kind, created_at, updated_at, generation, payload_json) VALUES (?,?,?,?,?,?,?)").run("sb-1", "active", "local", NOW, NOW, 1, JSON.stringify(record()));
      db.prepare("INSERT INTO omega_managed_sandbox_meter_deltas (sandbox_id, wall_ms, output_bytes, charged_at, payload_json) VALUES (?,?,?,?,?)").run("sb-1", 9, 3, NOW, JSON.stringify({ id: "sb-1", wallMs: 9, outputBytes: 3, at: NOW }));
    });
    const store = openStore();
    expect(store.registry.get("sb-1")).toMatchObject({ state: "active" });
    expect(store.meter.report("sb-1")).toMatchObject({ execCount: 1, wallMs: 9, outputBytes: 3 });
  });
});

describe("options", () => {
  it("rejects an empty database path and accepts an in-memory database", () => {
    expect(() => createManagedSandboxSqliteStateStore({ databasePath: "   " })).toThrow(/databasePath must be a non-empty string/);
    const memory = track(createManagedSandboxSqliteStateStore({ databasePath: ":memory:" }));
    memory.registry.upsert(record());
    expect(memory.registry.list()).toHaveLength(1);
    memory.close?.();
    memory.close?.(); // closing twice is harmless
  });
});
