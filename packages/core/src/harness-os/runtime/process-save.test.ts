import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentProcessKernel,
  restoreAgentProcessKernel,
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
import type { JsonObject } from "../../types.js";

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
    kernel.heartbeat("p0", { metadata: { step: 1 } });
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

  it("an object the caller uses again does not change the events already recorded", () => {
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
    // What the process itself was given stays the caller's object, as in 1.9.0: an edit is saved with the next save.
    expect([record!.metadata, record!.identity.metadata, record!.ref.metadata]).toEqual([
      { step: 3 },
      { step: 3 },
      { step: 3 },
    ]);
    expect(record!.events.map((event) => event.metadata)).toEqual([
      undefined,
      { step: 1 },
      { step: 2 },
      { step: 3 },
    ]);
    metadata.step = 3;
    expect(JSON.parse(JSON.stringify(kernel.listProcesses()))).toEqual(saved());
  });

  const edits: readonly [string, (record: AgentProcessRecord) => JsonObject][] = [
    ["the process", (record) => record.metadata!],
    ["its identity", (record) => record.identity.metadata!],
    ["its ref", (record) => record.ref.metadata!],
    ["its memory scope", (record) => record.memoryScopeRef!.metadata!],
    ["one of its events", (record) => record.events[1]!.metadata!],
    ["one of its charges", (record) => record.events[2]!.metadata!],
  ];
  it.each(edits)("metadata edited in place on %s is saved with the next save", (_name, of) => {
    const { store, saved } = open();
    const kernel = loadProcessKernel({ snapshotStore: store });
    kernel.spawn({
      id: "ended",
      identity: { role: "worker", metadata: { team: "x" } },
      metadata: { topic: "y" },
      memoryScopeRef: { metadata: {} },
    });
    kernel.spawn({ id: "other", identity: { role: "worker" } });
    kernel.start("ended", { metadata: { why: "z" } });
    kernel.recordSpend("ended", { tokens: 1, sourceId: "answer" });
    kernel.stop("ended");
    const table = () => JSON.parse(JSON.stringify(kernel.listProcesses())) as unknown;
    of(kernel.getProcess("ended")!).summary = "done";
    kernel.start("other");
    expect(of((saved() as AgentProcessRecord[])[0]!)).toMatchObject({ summary: "done" });
    expect(saved()).toEqual(table());
    delete of(kernel.getProcess("ended")!).summary;
    kernel.heartbeat("other");
    expect(of((saved() as AgentProcessRecord[])[0]!)).not.toHaveProperty("summary");
    expect(saved()).toEqual(table());
  });

  it("metadata edited in place after a restart is saved with the next save", () => {
    const { store, saved } = open();
    const first = loadProcessKernel({ snapshotStore: store });
    first.spawn({ id: "a", identity: { role: "worker" }, metadata: { topic: "y" } });
    first.spawn({ id: "b", identity: { role: "worker" } });
    const kernel = loadProcessKernel({ snapshotStore: store });
    kernel.start("b");
    const record = kernel.getProcess("a")!;
    // Read from storage, the process and its ref hold one object each.
    expect(record.metadata).not.toBe(record.ref.metadata);
    record.metadata!.topic = "of the process";
    kernel.heartbeat("b");
    expect(saved()).toMatchObject([{ metadata: { topic: "of the process" } }, {}]);
    record.ref.metadata!.topic = "of the ref";
    kernel.heartbeat("b");
    expect(saved()).toEqual(JSON.parse(JSON.stringify(kernel.listProcesses())));
    expect(saved()).toMatchObject([{ ref: { metadata: { topic: "of the ref" } } }, {}]);
  });

  it("metadata that no snapshot can hold is refused, and the next save works", () => {
    const { store, saved } = open();
    const kernel = loadProcessKernel({ snapshotStore: store });
    const metadata = { callback: () => undefined } as unknown as JsonObject;
    expect(() => kernel.spawn({ id: "a", identity: { role: "worker" }, metadata })).toThrow(
      /could not be cloned/,
    );
    expect(kernel.listProcesses()).toEqual([]);
    kernel.spawn({ id: "a", identity: { role: "worker" } });
    expect(() => kernel.start("a", { metadata })).toThrow(/could not be cloned/);
    kernel.start("a");
    expect(saved()).toMatchObject([{ status: "running", events: [{ seq: 0 }, { seq: 1 }] }]);
    // The same when it comes in place, on a process that is already saved.
    kernel.spawn({ id: "b", identity: { role: "worker" }, metadata: {} });
    const { metadata: own } = kernel.getProcess("b")!;
    Object.assign(own!, metadata);
    expect(() => kernel.heartbeat("a")).toThrow(/could not be cloned/);
    delete own!.callback;
    expect(kernel.heartbeat("a").events).toHaveLength(3);
  });
});

describe("a save that was done and then reports an error", () => {
  it("counts as done, also with a class value in the metadata", () => {
    class Label {
      readonly text = "x";
    }
    const file = path.join(tempDir(), "kernel.snapshot.json");
    const kernel = loadProcessKernel({ snapshotPath: file });
    const metadata = { label: new Label() } as unknown as JsonObject;
    kernel.spawn({ id: "a", identity: { role: "worker" }, metadata });
    const late: Parameters<typeof runWithPersistenceSyncIoForTest>[0] = {
      renameSync: (from, to) => {
        renameSync(from, to);
        throw new Error("fixture-late");
      },
    };
    expect(() => runWithPersistenceSyncIoForTest(late, () => kernel.start("a"))).toThrow(
      "fixture-late",
    );
    expect(kernel.getProcess("a")!.status).toBe("running");
    expect(kernel.heartbeat("a").events).toHaveLength(3);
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

  const texts: string[] = [];
  const kept: AgentProcessKernelSnapshot[] = [];
  const ways: readonly [string, (snapshot: AgentProcessKernelSnapshot) => void][] = [
    ["freezes it and makes the text", (s) => void texts.push(JSON.stringify(Object.freeze(s)))],
    ["seals it and makes the text", (s) => void texts.push(JSON.stringify(Object.seal(s)))],
    ["freezes it and reads it later", (s) => void kept.push(Object.freeze(s))],
    [
      "freezes it with everything in it, from the outside in",
      (s) => {
        deepFreeze(s);
        kept.push(s);
      },
    ],
  ];
  it.each(ways)("works when the store %s", (_name, saveSnapshot) => {
    texts.length = 0;
    kept.length = 0;
    const kernel = createDurableProcessKernel(createAgentProcessKernel(), {
      loadSnapshot: () => undefined,
      saveSnapshot,
    });
    kernel.spawn({ id: "a", identity: { role: "worker" } });
    kernel.start("a");
    kernel.recordSpend("a", { tokens: 3, sourceId: "answer" });
    const saved =
      texts.length > 0 ? texts.map((text) => JSON.parse(text) as AgentProcessKernelSnapshot) : kept;
    expect(saved.map(({ processes: [record] }) => [record!.status, record!.spend.tokens])).toEqual([
      ["starting", 0],
      ["running", 0],
      ["running", 3],
    ]);
    expect(saved[2]!.processes).toEqual(kernel.listProcesses());
  });

  const keeping: readonly [
    string,
    (keep: (s: AgentProcessKernelSnapshot) => void) => AgentProcessKernelSnapshotStore,
  ][] = [
    ["keeps the snapshots", (keep) => ({ loadSnapshot: () => undefined, saveSnapshot: keep })],
    [
      "keeps them frozen",
      (keep) => ({ loadSnapshot: () => undefined, saveSnapshot: (s) => keep(Object.freeze(s)) }),
    ],
    ...stores.map(({ name, open }): (typeof keeping)[number] => [
      `is the ${name} store with a saveSnapshot of your own around it`,
      (keep) => {
        const { store } = open();
        const save = store.saveSnapshot.bind(store);
        store.saveSnapshot = (snapshot) => {
          keep(snapshot);
          save(snapshot);
        };
        return store;
      },
    ]),
  ];
  it.each(keeping)("a store that %s keeps what each save held", (_name, make) => {
    const versions: AgentProcessKernelSnapshot[] = [];
    const kernel = loadProcessKernel({ snapshotStore: make((s) => void versions.push(s)) });
    const given = { chapter: 1 };
    const started = { state: "open" };
    kernel.spawn({ id: "book", identity: { role: "writer" }, metadata: given });
    kernel.start("book", { metadata: started });
    given.chapter = 2;
    kernel.recordSpend("book", { tokens: 4, sourceId: "two" });
    kernel.getProcess("book")!.metadata!.chapter = 3;
    kernel.getEvents("book")[1]!.metadata!.state = "closed";
    kernel.recordSpend("book", { tokens: 4, sourceId: "three" });
    given.chapter = 4;
    // Nobody has read a version until now.
    expect(
      versions.map(({ processes: [record] }) => [
        record!.metadata!.chapter,
        record!.events[1]?.metadata!.state,
        record!.spend.tokens,
      ]),
    ).toEqual([
      [1, undefined, 0],
      [1, "open", 0],
      [2, "open", 4],
      [3, "closed", 8],
    ]);
    const back = restoreAgentProcessKernel(versions[2]!);
    expect(back.getProcess("book")!.metadata).toEqual({ chapter: 2 });
  });

  it("can freeze the snapshot and hand it to a built-in store, print it, and not edit it after that", () => {
    const file = path.join(tempDir(), "kernel.snapshot.json");
    const inner = createFileProcessKernelSnapshotStore(file);
    let frozen: AgentProcessKernelSnapshot | undefined;
    const kernel = createDurableProcessKernel(createAgentProcessKernel(), {
      loadSnapshot: () => inner.loadSnapshot(),
      saveSnapshot: (snapshot) => {
        frozen = Object.freeze(snapshot);
        inner.saveSnapshot(frozen);
      },
    });
    kernel.spawn({ id: "a", identity: { role: "worker" } });
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(frozen)}\n`);
    expect(() => {
      (frozen as { processes: unknown }).processes = [];
    }).toThrow(TypeError);
    expect(inspect(frozen, { depth: 4 })).toContain("role: 'worker'");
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

/** The characters `JSON.stringify` makes while `run` runs. */
function textMade(run: () => void): number {
  const real = JSON.stringify;
  let characters = 0;
  JSON.stringify = ((...args: Parameters<typeof real>) => {
    const text = real(...args) as string | undefined;
    characters += text?.length ?? 0;
    return text;
  }) as typeof real;
  try {
    run();
  } finally {
    JSON.stringify = real;
  }
  return characters;
}

describe.each(stores)(
  "what one more answer costs does not grow with the answers already recorded, $name store",
  ({ open }) => {
    it("makes the text of the new event, not of the whole table again", () => {
      const { store, saved } = open();
      const inner = createAgentProcessKernel({ now: () => 1_000 });
      for (const id of ["a", "b"]) {
        inner.spawn({ id, identity: { role: "worker" } });
        inner.start(id);
        for (let i = 0; i < 1_000; i += 1)
          inner.recordSpend(id, { tokens: 1, sourceId: `${id}-${i}` });
      }
      const kernel = createDurableProcessKernel(inner, store);
      kernel.recordSpend("a", { tokens: 1, sourceId: "first save" });
      const made = textMade(() => kernel.recordSpend("a", { tokens: 1, sourceId: "one more" }));
      expect(made).toBeGreaterThan(0);
      expect(made).toBeLessThan(5_000);
      expect(saved()).toEqual(JSON.parse(JSON.stringify(kernel.listProcesses())));
    });

    it("a snapshot of your own that you edit between two saves is written as it is each time", () => {
      const { store, saved } = open();
      const kernel = createAgentProcessKernel({ now: () => 1_000 });
      kernel.spawn({ id: "a", identity: { role: "worker" } });
      const snapshot = kernel.snapshotKernel();
      store.saveSnapshot(snapshot);
      const record = snapshot.processes[0] as unknown as {
        status: string;
        events: { reason: string }[];
      };
      record.status = "paused";
      record.events[0]!.reason = "edited";
      store.saveSnapshot(snapshot);
      expect(saved()).toMatchObject([{ status: "paused", events: [{ reason: "edited" }] }]);
    });

    it("two kernels that take turns with one store each write their own table", () => {
      const { store, saved } = open();
      const kernels = [1, 2].map((tokens) => {
        const kernel = createDurableProcessKernel(
          createAgentProcessKernel({ now: () => 1_000 }),
          store,
        );
        kernel.spawn({ id: "a", identity: { role: `worker ${tokens}` } });
        kernel.start("a");
        return kernel;
      });
      for (let turn = 0; turn < 3; turn += 1) {
        for (const [index, kernel] of kernels.entries()) {
          for (let i = 0; i <= index; i += 1)
            kernel.recordSpend("a", { tokens: 1, sourceId: `${turn}-${i}` });
          expect(saved()).toEqual(JSON.parse(JSON.stringify(kernel.listProcesses())));
        }
      }
    });
  },
);

describe("the process file, text that needs care", () => {
  it("is what JSON.stringify writes, also for quotes, emoji, half characters and fields without a value", () => {
    const file = path.join(tempDir(), "kernel.snapshot.json");
    const kernel = loadProcessKernel({ snapshotPath: file, now: () => 1_000 });
    const metadata = {
      'a "key"\n': "\u2028 \ud83d\ude00 \ud800",
      none: undefined,
      list: [undefined, null, -0, 1e21],
      when: new Date(0),
    } as unknown as JsonObject;
    kernel.spawn({ id: 'a, ["events":', identity: { role: '],"events":[', metadata }, metadata });
    kernel.start('a, ["events":', { reason: "ü", metadata });
    kernel.heartbeat('a, ["events":', { metadata });
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(kernel.snapshotKernel())}\n`);
  });
});

describe("the SQLite rows of processes and events", () => {
  const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const rows = (databasePath: string): unknown => {
    const db = new sqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      return {
        processes: db
          .prepare("SELECT * FROM omega_agent_processes_current ORDER BY process_id")
          .all(),
        events: db
          .prepare(
            "SELECT * FROM omega_agent_process_events_current ORDER BY process_id, event_seq",
          )
          .all(),
        newest: db
          .prepare(
            "SELECT captured_at, process_count, payload_json FROM omega_process_kernel_snapshots ORDER BY snapshot_seq DESC LIMIT 1",
          )
          .all(),
      };
    } finally {
      db.close();
    }
  };
  const openAt = (databasePath: string): AgentProcessKernelSnapshotStore => {
    const store = createAgentProcessKernelSqliteSnapshotStore({ databasePath });
    cleanups.push(() => store.close?.());
    return store;
  };
  /** The rows a full rewrite of the same table gives. */
  const rewritten = (kernel: PreemptibleProcessKernel): unknown => {
    const databasePath = path.join(tempDir(), "whole.db");
    openAt(databasePath).saveSnapshot(kernel.snapshotKernel());
    return rows(databasePath);
  };

  it("are the same as when all of them are written again, after every change", () => {
    const databasePath = path.join(tempDir(), "kernel.db");
    let at = 1_000;
    const kernel = loadProcessKernel({ snapshotStore: openAt(databasePath), now: () => at });
    for (const change of changes) {
      change(kernel, () => {
        at += 10_000;
      });
      expect(rows(databasePath)).toEqual(rewritten(kernel));
    }
  });

  it("are the same after metadata was edited in place", () => {
    const databasePath = path.join(tempDir(), "kernel.db");
    const kernel = loadProcessKernel({ snapshotStore: openAt(databasePath), now: () => 1_000 });
    kernel.spawn({ id: "a", identity: { role: "worker" }, metadata: {} });
    kernel.spawn({ id: "b", identity: { role: "worker" } });
    kernel.start("a", { metadata: { note: "first" } });
    kernel.recordSpend("a", { tokens: 1, sourceId: "answer" });
    kernel.getProcess("a")!.metadata!.note = "edited";
    kernel.start("b");
    expect(rows(databasePath)).toEqual(rewritten(kernel));
    kernel.getEvents("a")[1]!.metadata!.note = "edited";
    kernel.heartbeat("b");
    expect(rows(databasePath)).toEqual(rewritten(kernel));
  });

  it("hold no process that the newest table does not have", () => {
    const databasePath = path.join(tempDir(), "kernel.db");
    const store = openAt(databasePath);
    const kernels = ["a", "b"].map((id) => {
      const kernel = createDurableProcessKernel(
        createAgentProcessKernel({ now: () => 1_000 }),
        store,
      );
      kernel.spawn({ id, identity: { role: "worker" } });
      return kernel;
    });
    for (const kernel of [...kernels, ...kernels]) {
      kernel.markOrphans();
      expect(rows(databasePath)).toEqual(rewritten(kernel));
    }
    // A snapshot of your own with one process less, then the table again.
    const [first] = kernels;
    first!.spawn({ id: "c", identity: { role: "worker" } });
    const whole = first!.snapshotKernel();
    store.saveSnapshot({ ...whole, processes: whole.processes.slice(0, 1) });
    expect(rows(databasePath)).toMatchObject({ processes: [{ process_id: "a" }] });
    first!.start("a");
    expect(rows(databasePath)).toEqual(rewritten(first!));
  });

  it("are whole again after another program changed them, and after a save that failed", () => {
    const databasePath = path.join(tempDir(), "kernel.db");
    const kernel = loadProcessKernel({ snapshotStore: openAt(databasePath), now: () => 1_000 });
    for (const id of ["a", "b"]) {
      kernel.spawn({ id, identity: { role: "worker" } });
      kernel.start(id);
    }
    const other = new sqlite.DatabaseSync(databasePath);
    cleanups.push(() => other.close());
    other.exec(
      "DELETE FROM omega_agent_processes_current WHERE process_id = 'b'; UPDATE omega_agent_processes_current SET status = 'edited';",
    );
    kernel.heartbeat("a");
    expect(rows(databasePath)).toEqual(rewritten(kernel));
    other.exec(
      "CREATE TRIGGER fixture_fail BEFORE INSERT ON omega_agent_process_events_current WHEN NEW.event_type = 'paused' BEGIN SELECT RAISE(ABORT, 'fixture-save'); END;",
    );
    expect(() => kernel.pause("a")).toThrow("fixture-save");
    other.exec("DROP TRIGGER fixture_fail;");
    kernel.heartbeat("b");
    expect(rows(databasePath)).toEqual(rewritten(kernel));
  });
});
