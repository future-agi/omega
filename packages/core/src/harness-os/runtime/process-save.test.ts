import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentProcessKernel,
  type AgentProcessKernelSnapshot,
  type AgentProcessRecord,
} from "../../harness-os-process-kernel.js";
import {
  createAgentProcessKernelPostgresSnapshotStore,
  createAgentProcessKernelSqliteSnapshotStore,
  createDurableProcessKernel,
  createFileProcessKernelSnapshotStore,
  loadProcessKernel,
  type AgentProcessKernelSnapshotStore,
  type PreemptibleProcessKernel,
} from "./durable-process-kernel.js";
import { runWithPersistenceSyncIoForTest } from "./persistence.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-process-save-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Each built-in store, a way to read the newest state it saved, and a way to make its next saves fail. */
interface StoreCase {
  readonly name: string;
  readonly open: () => {
    store: AgentProcessKernelSnapshotStore;
    saved: () => unknown;
    failing: (run: () => void) => void;
  };
}

const stores: readonly StoreCase[] = [
  {
    name: "file",
    open: () => {
      const file = path.join(tempDir(), "kernel.snapshot.json");
      return {
        store: createFileProcessKernelSnapshotStore(file),
        saved: () =>
          (JSON.parse(readFileSync(file, "utf8")) as AgentProcessKernelSnapshot).processes,
        failing: (run) =>
          runWithPersistenceSyncIoForTest(
            {
              renameSync: () => {
                throw new Error("fixture-save");
              },
            },
            run,
          ),
      };
    },
  },
  {
    name: "sqlite",
    open: () => {
      const databasePath = path.join(tempDir(), "kernel.db");
      const store = createAgentProcessKernelSqliteSnapshotStore({ databasePath });
      cleanups.push(() => store.close?.());
      const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      return {
        store,
        saved: () => store.loadSnapshot()?.processes,
        failing: (run) => {
          const other = new sqlite.DatabaseSync(databasePath);
          other.exec(
            "CREATE TRIGGER fixture_fail BEFORE INSERT ON omega_process_kernel_snapshots BEGIN SELECT RAISE(ABORT, 'fixture-save'); END;",
          );
          try {
            run();
          } finally {
            other.exec("DROP TRIGGER fixture_fail;");
            other.close();
          }
        },
      };
    },
  },
  {
    name: "postgres",
    open: () => {
      // The rows a save sends, kept by process id: what the processes table holds.
      const rows = new Map<string, string>();
      let ids: string[] = [];
      let fail = false;
      const store = createAgentProcessKernelPostgresSnapshotStore({
        client: {
          query: (sql, params = []) => {
            if (/^\s*SELECT/.test(sql)) {
              if (ids.length === 0) return [];
              const records = Object.fromEntries(
                ids.map((id) => [id, JSON.parse(rows.get(id)!) as unknown]),
              );
              return [
                {
                  payload_json: JSON.stringify({
                    snapshot: {
                      protocol: "omega-agent-process-kernel-snapshot/v0",
                      version: 1,
                      capturedAt: "",
                      processIds: ids,
                    },
                    records,
                  }),
                },
              ];
            }
            if (!sql.includes("BEGIN;")) return [];
            if (fail) throw new Error("fixture-save");
            ids = (JSON.parse(String(params[2])) as { processIds: string[] }).processIds;
            for (const value of params.slice(3)) {
              if (typeof value !== "string" || !value.startsWith("{")) continue;
              const row = JSON.parse(value) as { ref?: { id: string } };
              if (row.ref !== undefined) rows.set(row.ref.id, value);
            }
            return [];
          },
        },
      });
      return {
        store,
        saved: () => ids.map((id) => JSON.parse(rows.get(id)!) as unknown),
        failing: (run) => {
          fail = true;
          try {
            run();
          } finally {
            fail = false;
          }
        },
      };
    },
  },
];

function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const item of Object.values(value)) deepFreeze(item);
}

/** Every call that changes the table, with what has to be true first. Each entry is one save. */
const changes: readonly ((kernel: PreemptibleProcessKernel, tick: () => void) => unknown)[] = [
  (k) =>
    k.spawn({
      id: "a",
      identity: { role: "worker", metadata: { team: { name: "x" } } },
      metadata: { list: [1, { two: 2 }] },
      permissions: ["read"],
    }),
  (k) =>
    k.spawn({
      id: "b",
      identity: { role: "worker" },
      budget: { maxTokens: 5 },
      policy: { killOnBudgetExceeded: true },
    }),
  (k) =>
    k.spawn({
      id: "c",
      identity: { role: "worker" },
      budget: { maxTokens: 5 },
      parentProcessId: "gone",
    }),
  (k) => k.start("a", { metadata: { why: { deep: true } } }),
  (k) => k.start("b"),
  (k) => k.start("c"),
  (k) => k.heartbeat("a", { metadata: { beat: 1 } }),
  (k) => k.recordSpend("a", { tokens: 7, costUsd: 0.5, sourceId: "one" }),
  (k) => k.recordSpend("a", { tokens: 7, costUsd: 0.5, sourceId: "one" }),
  (k) => k.recordSpend("a", { tokens: 1 }),
  (k) => k.recordSpend("c", { tokens: 9, sourceId: "over, not killed" }),
  (k) => k.recordSpend("b", { tokens: 9, sourceId: "over, killed" }),
  (k) => k.recordSpend("b", { tokens: 1, sourceId: "after the end" }),
  (k) => k.pause("a"),
  (k) => k.resume("a"),
  (k) => k.hibernate("a"),
  (k) => k.wake("a"),
  (k) => k.preempt("a", "a more urgent chat"),
  (k) => k.resume("a"),
  (k, tick) => {
    tick();
    return k.markStale(1_000);
  },
  (k) => k.markOrphans(),
  (k) => k.requestStop("a"),
  (k) => k.stop("a"),
  (k) => k.fail("c", "broke"),
  (k) => k.spawn({ id: "d", identity: { role: "worker" } }),
  (k) => k.kill("d", { category: "policy" }),
];

describe.each(stores)("a save of the process table shares its records, $name store", ({ open }) => {
  it("copies no record, however many there are", () => {
    const { store } = open();
    const kernel = loadProcessKernel({ snapshotStore: store });
    for (let i = 0; i < 20; i += 1) kernel.spawn({ id: `p${i}`, identity: { role: "worker" } });
    kernel.start("p0");
    const copied: object[] = [];
    const real = structuredClone;
    vi.stubGlobal("structuredClone", (value: object) => {
      copied.push(value);
      return real(value);
    });
    kernel.recordSpend("p0", { tokens: 1, sourceId: "answer" });
    // The metadata of the one new event is all that may be copied.
    expect(copied.map((value) => Object.keys(value))).toEqual([["sourceId", "delta"]]);
  });

  it("no change edits a record in place, and what is saved is what the table holds", () => {
    const { store, saved } = open();
    let at = 1_000;
    const inner = createAgentProcessKernel({ now: () => (at += 1) });
    const kernel = createDurableProcessKernel(inner, store);
    const earlier: { record: AgentProcessRecord; text: string }[] = [];
    for (const change of changes) {
      change(kernel, () => {
        at += 10_000;
      });
      for (const record of inner.listProcesses()) {
        deepFreeze(record);
        earlier.push({ record, text: JSON.stringify(record) });
      }
      expect(saved()).toEqual(JSON.parse(JSON.stringify(kernel.snapshotKernel().processes)));
    }
    // Every version of every record is still what it was.
    for (const { record, text } of earlier) expect(JSON.stringify(record)).toBe(text);
    const reopened = loadProcessKernel({ snapshotStore: store });
    expect(JSON.parse(JSON.stringify(reopened.listProcesses()))).toEqual(
      JSON.parse(JSON.stringify(kernel.listProcesses())),
    );
  });

  it("a save that fails leaves the live table, its events and its charged sources as they were", () => {
    const { store, saved, failing } = open();
    const inner = createAgentProcessKernel({ now: () => 1_000 });
    const kernel = createDurableProcessKernel(inner, store);
    kernel.spawn({ id: "a", identity: { role: "worker" } });
    kernel.start("a");
    kernel.recordSpend("a", { tokens: 1, sourceId: "kept" });
    const before = inner.getProcess("a")!;
    const text = JSON.stringify(inner.listProcesses());
    failing(() => {
      expect(() => kernel.recordSpend("a", { tokens: 5, sourceId: "refused" })).toThrow(
        "fixture-save",
      );
      expect(() => kernel.spawn({ id: "b", identity: { role: "worker" } })).toThrow("fixture-save");
      expect(() => kernel.stop("a")).toThrow("fixture-save");
    });
    expect(inner.getProcess("a")).toBe(before);
    expect(JSON.stringify(inner.listProcesses())).toBe(text);
    // Another amount for the refused source would be an error if the failed call had kept it.
    expect(kernel.recordSpend("a", { tokens: 6, sourceId: "refused" }).spend.tokens).toBe(7);
    expect(kernel.recordSpend("a", { tokens: 6, sourceId: "refused" }).spend.tokens).toBe(7);
    expect(() => kernel.recordSpend("a", { tokens: 5, sourceId: "refused" })).toThrow(
      /already recorded with a different delta/,
    );
    expect(saved()).toEqual(JSON.parse(JSON.stringify(inner.listProcesses())));
  });

  it("an object the caller uses again does not change what is already recorded", () => {
    const { store, saved } = open();
    const kernel = loadProcessKernel({ snapshotStore: store });
    const metadata = { step: 1 };
    kernel.spawn({ id: "a", identity: { role: "worker", metadata }, metadata });
    kernel.start("a", { metadata });
    metadata.step = 2;
    kernel.heartbeat("a", { metadata });
    metadata.step = 3;
    kernel.pause("a", { metadata });
    metadata.step = 4;
    const [record] = saved() as AgentProcessRecord[];
    expect([record!.metadata, record!.identity.metadata, record!.ref.metadata]).toEqual([
      { step: 1 },
      { step: 1 },
      { step: 1 },
    ]);
    expect(record!.events.map((event) => event.metadata)).toEqual([
      undefined,
      { step: 1 },
      { step: 2 },
      { step: 3 },
    ]);
    expect(JSON.parse(JSON.stringify(kernel.listProcesses()))).toEqual(saved());
  });
});

describe("a store of your own still gets copies", () => {
  it("can keep, edit and compare what it is given without touching the live table", () => {
    const kept: AgentProcessKernelSnapshot[] = [];
    const store: AgentProcessKernelSnapshotStore = {
      loadSnapshot: () => undefined,
      saveSnapshot: (snapshot) => {
        for (const record of snapshot.processes)
          (record.identity as { role: string }).role = "redacted";
        (snapshot.processes as AgentProcessRecord[]).reverse();
        kept.push(snapshot);
      },
    };
    const kernel = createDurableProcessKernel(createAgentProcessKernel(), store);
    kernel.spawn({ id: "a", identity: { role: "worker" } });
    kernel.spawn({ id: "b", identity: { role: "worker" } });
    expect(kernel.listProcesses().map((record) => record.identity.role)).toEqual([
      "worker",
      "worker",
    ]);
    expect(kept[1]!.processes.map((record) => [record.ref.id, record.identity.role])).toEqual([
      ["b", "redacted"],
      ["a", "redacted"],
    ]);
    expect(Object.keys(kept[1]!)).toEqual(["protocol", "version", "capturedAt", "processes"]);
  });

  it("a wrapper around a built-in store decides what is written", () => {
    const file = path.join(tempDir(), "kernel.snapshot.json");
    const inner = createFileProcessKernelSnapshotStore(file);
    let edit: (snapshot: { processes: AgentProcessRecord[]; tenant?: string }) => void = () =>
      undefined;
    const store: AgentProcessKernelSnapshotStore = {
      loadSnapshot: () => inner.loadSnapshot(),
      saveSnapshot: (snapshot) => {
        edit(snapshot as unknown as { processes: AgentProcessRecord[] });
        inner.saveSnapshot(snapshot);
      },
    };
    const kernel = createDurableProcessKernel(createAgentProcessKernel(), store);
    const written = () =>
      JSON.parse(readFileSync(file, "utf8")) as AgentProcessKernelSnapshot & { tenant?: string };
    kernel.spawn({ id: "a", identity: { role: "worker" }, metadata: { note: "private" } });
    expect(written().processes[0]!.metadata).toEqual({ note: "private" });
    edit = (snapshot) => {
      delete (snapshot.processes[0] as { metadata?: unknown }).metadata;
    };
    kernel.start("a");
    expect(written().processes[0]!.metadata).toBeUndefined();
    expect(kernel.getProcess("a")!.metadata).toEqual({ note: "private" });
    edit = (snapshot) => {
      snapshot.tenant = "t1";
    };
    kernel.heartbeat("a");
    expect(written()).toMatchObject({ tenant: "t1", processes: [{ status: "running" }] });
    edit = (snapshot) => {
      snapshot.processes = [];
    };
    kernel.heartbeat("a");
    expect(written().processes).toEqual([]);
    expect(kernel.getProcess("a")!.events).toHaveLength(4);
  });
});

describe("the process file keeps the format every 1.x version reads", () => {
  it("is one JSON document with the same text as before", () => {
    const file = path.join(tempDir(), "kernel.snapshot.json");
    let at = 1_000;
    const kernel = loadProcessKernel({ snapshotPath: file, now: () => at });
    for (const change of changes) {
      change(kernel, () => {
        at += 10_000;
      });
      expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(kernel.snapshotKernel())}\n`);
    }
  });
});
