/**
 * Event-log integrity, part 2 (known issues "The event log's anchor sits beside the log" and "A failed event-log
 * check has no repair command"): SQLite and Postgres event stores keep the same chain-head anchor and verify on
 * load as the file log, and `repairMemoryEventLog` cuts a broken log back to its last verified event without
 * deleting anything. The Postgres cases run against a fake query client backed by an in-memory SQLite database.
 * Synthetic fixtures only.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import * as memory from "./index.js";
import { createMemoryEventLog, createMemoryPostgresEventStore, createMemorySqliteEventStore, type MemoryEventLog, type MemoryEventStore, type MemoryPostgresQueryClient } from "./index.js";

interface RawDb {
  exec(sql: string): void;
  prepare(sql: string): { all(...p: unknown[]): unknown[]; run(...p: unknown[]): unknown };
  close(): void;
}
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => RawDb };

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-store-anchor-"));
  dirs.push(dir);
  return dir;
}
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const add = (log: MemoryEventLog, text: string) => log.append({ kind: "claim", scope, producer, content: { text } });
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code ?? "none";
  }
  return "none";
};
const NOW = "2026-11-20T00:00:00.000Z";
const now = () => NOW;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const repairApi = (memory as any).repairMemoryEventLog as (options: Record<string, unknown>) => Record<string, any>;
const repair = (options: Record<string, unknown>) => repairApi({ now, ...options });

/** A Postgres client over an in-memory SQLite database: just enough SQL translation for the event store. */
function fakePg(): { client: MemoryPostgresQueryClient; db: RawDb } {
  const db = new DatabaseSync(":memory:");
  const client: MemoryPostgresQueryClient = {
    query(sql, params = []) {
      const ordered: unknown[] = [];
      const text = sql
        .replace(/CREATE (?:SCHEMA|INDEX) IF NOT EXISTS[^;]*;/g, "")
        .replace(/"public"\./g, "")
        .replace(/::(?:jsonb|text)/g, "")
        .replace(/\bJSONB\b/g, "TEXT")
        .replace(/\bBIGINT\b/g, "INTEGER")
        .replace(/\$(\d+)/g, (_m, n: string) => {
          ordered.push(params[Number(n) - 1] ?? null);
          return "?";
        });
      if (/^\s*SELECT/i.test(text)) return db.prepare(text).all(...ordered) as Record<string, unknown>[];
      if (ordered.length > 0) db.prepare(text).run(...ordered);
      else db.exec(text);
      return [];
    },
    close() {}
  };
  return { client, db };
}

interface Backend {
  readonly name: string;
  /** Open a fresh handle on the same persistent store. */
  open(): MemoryEventStore;
  /** Run SQL directly against the store's database, bypassing the log. */
  raw(sql: string): void;
  rows(sql: string): Record<string, unknown>[];
  readonly events: string;
  readonly anchor: string;
  readonly quarantine: string;
  readonly repairs: string;
}
async function sqliteBackend(): Promise<Backend> {
  const databasePath = path.join(await tmp(), "events.sqlite");
  const withDb = <T>(fn: (db: RawDb) => T): T => {
    const db = new DatabaseSync(databasePath);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  return {
    name: "sqlite",
    open: () => createMemorySqliteEventStore({ databasePath }),
    raw: (sql) => withDb((db) => db.exec(sql)),
    rows: (sql) => withDb((db) => db.prepare(sql).all() as Record<string, unknown>[]),
    events: "omega_memory_events",
    anchor: "omega_memory_event_anchor",
    quarantine: "omega_memory_events_quarantine",
    repairs: "omega_memory_events_repairs"
  };
}
function pgBackend(): Backend {
  const { client, db } = fakePg();
  return {
    name: "postgres",
    open: () => createMemoryPostgresEventStore({ client }),
    raw: (sql) => db.exec(sql),
    rows: (sql) => db.prepare(sql).all() as Record<string, unknown>[],
    events: "omega_memory_events",
    anchor: "omega_memory_events_anchor",
    quarantine: "omega_memory_events_quarantine",
    repairs: "omega_memory_events_repairs"
  };
}
const backends: [string, () => Promise<Backend>][] = [
  ["sqlite", sqliteBackend],
  ["postgres", async () => pgBackend()]
];

/** Four events through a log on `backend`, then the handle closed (a sqlite file stays on disk). */
function seed(backend: Backend, count = 4): string[] {
  const store = backend.open();
  const log = createMemoryEventLog({ eventStore: store });
  const ids = Array.from({ length: count }, (_unused, index) => add(log, `event ${index}`).id);
  if (backend.name === "sqlite") store.close?.();
  return ids;
}
const tamperPayload = (backend: Backend, seq: number): void =>
  backend.raw(`UPDATE ${backend.events} SET payload_json = replace(payload_json, 'event ${seq}', 'EVIL ${seq}') WHERE event_seq = ${seq}`);

describe.each(backends)("%s event store: anchor and verify on load", (_name, make) => {
  it("keeps an anchor with the chain head, replaced on every append", async () => {
    const backend = await make();
    const store = backend.open();
    const log = createMemoryEventLog({ eventStore: store });
    add(log, "one");
    const second = add(log, "two");
    const anchor = (store as { readAnchor?: () => unknown }).readAnchor?.();
    expect(anchor).toMatchObject({ protocol: "omega-memory-event-anchor/v1", seq: second.seq, hash: second.eventHash });
    expect(backend.rows(`SELECT * FROM ${backend.anchor}`)).toHaveLength(1);
  });

  it("a clean store reopens verified with the anchor ok", async () => {
    const backend = await make();
    seed(backend);
    const reopened = createMemoryEventLog({ eventStore: backend.open() });
    expect(reopened.loadReport()).toMatchObject({ verified: true, anchor: "ok", loadedEvents: 4 });
    expect(add(reopened, "more").seq).toBe(4);
  });

  it("a tampered row fails verification at open and refuses append", async () => {
    const backend = await make();
    seed(backend);
    tamperPayload(backend, 2);
    const reopened = createMemoryEventLog({ eventStore: backend.open() });
    expect(reopened.loadReport()).toMatchObject({ verified: false });
    expect(reopened.loadReport()?.verification).toMatchObject({ ok: false, brokenAtSeq: 2, reason: "content_hash_mismatch" });
    expect(reopened.list()).toHaveLength(4); // still readable
    expect(codeOf(() => add(reopened, "nope"))).toBe("MEV_CHAIN_UNVERIFIED");
  });

  it("a cut at the end of the store is caught against the anchor", async () => {
    const backend = await make();
    seed(backend);
    backend.raw(`DELETE FROM ${backend.events} WHERE event_seq >= 2`);
    const reopened = createMemoryEventLog({ eventStore: backend.open() });
    expect(reopened.loadReport()).toMatchObject({ verified: false, anchor: "failed" });
    expect(reopened.loadReport()?.verification).toMatchObject({ ok: false, reason: "anchor_ahead" });
    expect(codeOf(() => add(reopened, "nope"))).toBe("MEV_CHAIN_UNVERIFIED");
  });

  it("a store emptied of every row is not read as a fresh one", async () => {
    const backend = await make();
    seed(backend);
    backend.raw(`DELETE FROM ${backend.events}`);
    const reopened = createMemoryEventLog({ eventStore: backend.open() });
    expect(reopened.loadReport()).toMatchObject({ verified: false });
    expect(codeOf(() => add(reopened, "nope"))).toBe("MEV_CHAIN_UNVERIFIED");
  });

  it("a rewritten chain with another head differs from the anchor", async () => {
    const backend = await make();
    seed(backend);
    backend.raw(`UPDATE ${backend.anchor} SET anchor_json = replace(anchor_json, '"hash":"', '"hash":"0')`); // the head the anchor holds is no longer the log's
    const reopened = createMemoryEventLog({ eventStore: backend.open() });
    expect(reopened.loadReport()?.verification).toMatchObject({ ok: false, reason: "anchor_mismatch" });
  });

  it("verifyOnLoad: false skips the check and the log appends", async () => {
    const backend = await make();
    seed(backend);
    tamperPayload(backend, 1);
    const reopened = createMemoryEventLog({ eventStore: backend.open(), verifyOnLoad: false });
    expect(reopened.loadReport()?.verified).toBeUndefined();
    expect(add(reopened, "fine").seq).toBe(4);
  });

  it("acknowledgeFailedVerification lets a failed store append", async () => {
    const backend = await make();
    seed(backend);
    tamperPayload(backend, 1);
    const reopened = createMemoryEventLog({ eventStore: backend.open(), acknowledgeFailedVerification: true });
    expect(reopened.loadReport()).toMatchObject({ verified: false });
    expect(add(reopened, "acknowledged").seq).toBe(4);
  });

  it("anchor: false writes no anchor and reports it off", async () => {
    const backend = await make();
    const store = backend.open();
    const log = createMemoryEventLog({ eventStore: store, anchor: false });
    add(log, "one");
    expect(backend.rows(`SELECT * FROM ${backend.anchor}`)).toHaveLength(0);
    expect(createMemoryEventLog({ eventStore: store, anchor: false }).loadReport()).toMatchObject({ verified: true, anchor: "off" });
  });

  it("anchorSink receives each new head after it is durable", async () => {
    const backend = await make();
    const heads: { seq: number; hash: string }[] = [];
    const log = createMemoryEventLog({ eventStore: backend.open(), anchorSink: (anchor) => heads.push(anchor) });
    const a = add(log, "one");
    const b = add(log, "two");
    expect(heads.map((head) => head.seq)).toEqual([a.seq, b.seq]);
    expect(heads[1]?.hash).toBe(b.eventHash);
  });

  it("a store written before anchors loads with the anchor absent and gains one on the next append", async () => {
    const backend = await make();
    const store = backend.open();
    const old = createMemoryEventLog({ eventStore: store, anchor: false });
    add(old, "one");
    add(old, "two");
    const reopened = createMemoryEventLog({ eventStore: store });
    expect(reopened.loadReport()).toMatchObject({ verified: true, anchor: "absent" });
    const third = add(reopened, "three");
    expect((store as { readAnchor?: () => unknown }).readAnchor?.()).toMatchObject({ seq: third.seq, hash: third.eventHash });
  });

  it("an option that only Object.prototype holds is not read", async () => {
    const backend = await make();
    seed(backend);
    tamperPayload(backend, 1);
    const store = backend.open();
    const holder = Object.prototype as unknown as Record<string, unknown>;
    holder.verifyOnLoad = false;
    holder.anchor = false;
    try {
      const reopened = createMemoryEventLog({ eventStore: store });
      expect(reopened.loadReport()).toMatchObject({ verified: false, anchor: "ok" });
    } finally {
      delete holder.verifyOnLoad;
      delete holder.anchor;
    }
  });
});

describe("file log: repairMemoryEventLog", () => {
  const fileWith = async (count = 4): Promise<{ file: string; log: MemoryEventLog }> => {
    const file = path.join(await tmp(), "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    for (let i = 0; i < count; i += 1) add(log, `event ${i}`);
    return { file, log };
  };

  it("is exported", () => {
    expect(typeof repairApi).toBe("function");
  });

  it("a tampered event: backup is byte-identical, the log verifies afterwards and the dropped range is recorded", async () => {
    const { file } = await fileWith();
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    lines[1] = lines[1]!.replace("event 1", "EVIL 1");
    writeFileSync(file, `${lines.join("\n")}\n`);
    const damaged = readFileSync(file);

    const result = repair({ filePath: file });
    expect(result).toMatchObject({ status: "repaired", dryRun: false, keptThroughSeq: 0, dropped: { fromSeq: 1, toSeq: 3, events: 3 } });
    expect(result.before).toMatchObject({ ok: false, brokenAtSeq: 1 });
    expect(result.backupPath).toMatch(/\.pre-repair-2026-11-20T00-00-00\.000Z$/);
    expect(readFileSync(result.backupPath as string).equals(damaged)).toBe(true);

    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.loadReport()).toMatchObject({ verified: true, anchor: "ok" });
    expect(reopened.list()).toHaveLength(1);
    expect(add(reopened, "after repair").seq).toBe(1);

    const journal = readFileSync(`${file}.repairs.jsonl`, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(journal.at(-1)).toMatchObject({ kind: "chain_truncated", droppedFromSeq: 1, droppedToSeq: 3, backupPath: result.backupPath });
  });

  it("a cut file: nothing is dropped, the anchor is rewritten to the real head", async () => {
    const { file } = await fileWith();
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    writeFileSync(file, `${lines.slice(0, 2).join("\n")}\n`);
    const cut = readFileSync(file);

    const result = repair({ filePath: file });
    expect(result).toMatchObject({ status: "repaired", keptThroughSeq: 1, dropped: { events: 0 } });
    expect(result.before).toMatchObject({ ok: false, reason: "anchor_ahead" });
    expect(readFileSync(file).equals(cut)).toBe(true);
    expect(readFileSync(result.backupPath as string).equals(cut)).toBe(true);
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.loadReport()).toMatchObject({ verified: true, anchor: "ok" });
    expect(add(reopened, "next").seq).toBe(2);
  });

  it("a recomputed chain with another head is cut back at the anchored sequence", async () => {
    const { file } = await fileWith();
    const real = readFileSync(`${file}.anchor.json`, "utf8");
    const other = path.join(await tmp(), "other.jsonl");
    const forged = createMemoryEventLog({ filePath: other, anchor: false });
    for (let i = 0; i < 4; i += 1) add(forged, `forged ${i}`);
    copyFileSync(other, file);
    expect(readFileSync(`${file}.anchor.json`, "utf8")).toBe(real);
    const result = repair({ filePath: file });
    expect(result).toMatchObject({ status: "repaired", keptThroughSeq: 2, dropped: { fromSeq: 3, toSeq: 3, events: 1 } });
    expect(createMemoryEventLog({ filePath: file }).loadReport()).toMatchObject({ verified: true });
  });

  it("dryRun reports the plan and changes nothing", async () => {
    const { file } = await fileWith();
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    lines[2] = lines[2]!.replace("event 2", "EVIL 2");
    writeFileSync(file, `${lines.join("\n")}\n`);
    const before = readFileSync(file);
    const anchorBefore = readFileSync(`${file}.anchor.json`);
    const result = repair({ filePath: file, dryRun: true });
    expect(result).toMatchObject({ status: "would_repair", dryRun: true, keptThroughSeq: 1, dropped: { fromSeq: 2, toSeq: 3, events: 2 } });
    expect(result.backupPath).toBeUndefined();
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readFileSync(`${file}.anchor.json`).equals(anchorBefore)).toBe(true);
    expect(existsSync(`${file}.repairs.jsonl`)).toBe(false);
  });

  it("a healthy log is a no-op: no backup, no write", async () => {
    const { file } = await fileWith();
    const before = readFileSync(file);
    const result = repair({ filePath: file });
    expect(result).toMatchObject({ status: "healthy", dryRun: false });
    expect(result.backupPath).toBeUndefined();
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(existsSync(`${file}.repairs.jsonl`)).toBe(false);
    expect(existsSync(`${file}.pre-repair-${NOW.replace(/:/g, "-")}`)).toBe(false);
  });

  it("passes the rewritten anchor to anchorSink", async () => {
    const { file } = await fileWith();
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    lines[3] = lines[3]!.replace("event 3", "EVIL 3");
    writeFileSync(file, `${lines.join("\n")}\n`);
    const heads: { seq: number }[] = [];
    repair({ filePath: file, anchorSink: (anchor: { seq: number }) => heads.push(anchor) });
    expect(heads.map((head) => head.seq)).toEqual([2]);
  });

  it("refuses to run without exactly one of filePath and eventStore", () => {
    expect(codeOf(() => repair({}))).toBe("MEV_INVALID_PERSISTENCE");
  });
});

describe.each(backends)("%s event store: repairMemoryEventLog", (_name, make) => {
  it("moves the dropped rows to a quarantine table, keeps the verified prefix and records the repair", async () => {
    const backend = await make();
    seed(backend);
    tamperPayload(backend, 1);
    const store = backend.open();
    const result = repair({ eventStore: store });
    expect(result).toMatchObject({ status: "repaired", keptThroughSeq: 0, dropped: { fromSeq: 1, toSeq: 3, events: 3 } });
    expect(String(result.quarantineTable)).toContain("omega_memory_events_quarantine");

    expect(backend.rows(`SELECT event_seq FROM ${backend.events} ORDER BY event_seq`).map((r) => r.event_seq)).toEqual([0]);
    const quarantined = backend.rows(`SELECT event_seq, payload_json FROM ${backend.quarantine} ORDER BY event_seq`);
    expect(quarantined.map((r) => r.event_seq)).toEqual([1, 2, 3]);
    expect(String(quarantined[0]?.payload_json)).toContain("EVIL 1"); // the tampered row is kept as evidence
    const repairs = backend.rows(`SELECT record_json FROM ${backend.repairs}`);
    expect(repairs).toHaveLength(1);
    expect(JSON.parse(String(repairs[0]?.record_json))).toMatchObject({ kind: "chain_truncated", droppedFromSeq: 1, droppedToSeq: 3 });

    const reopened = createMemoryEventLog({ eventStore: store });
    expect(reopened.loadReport()).toMatchObject({ verified: true, anchor: "ok" });
    expect(add(reopened, "after repair").seq).toBe(1);
  });

  it("a cut store: nothing is quarantined and the anchor is rewritten", async () => {
    const backend = await make();
    seed(backend);
    backend.raw(`DELETE FROM ${backend.events} WHERE event_seq >= 2`);
    const store = backend.open();
    const result = repair({ eventStore: store });
    expect(result).toMatchObject({ status: "repaired", keptThroughSeq: 1, dropped: { events: 0 } });
    expect(backend.rows(`SELECT * FROM ${backend.quarantine}`)).toHaveLength(0);
    expect(createMemoryEventLog({ eventStore: store }).loadReport()).toMatchObject({ verified: true, anchor: "ok" });
  });

  it("dryRun reports the plan and changes nothing", async () => {
    const backend = await make();
    seed(backend);
    tamperPayload(backend, 2);
    const store = backend.open();
    const result = repair({ eventStore: store, dryRun: true });
    expect(result).toMatchObject({ status: "would_repair", keptThroughSeq: 1, dropped: { fromSeq: 2, toSeq: 3, events: 2 } });
    expect(backend.rows(`SELECT event_seq FROM ${backend.events}`)).toHaveLength(4);
    expect(backend.rows(`SELECT * FROM ${backend.repairs}`)).toHaveLength(0);
  });

  it("a healthy store is a no-op", async () => {
    const backend = await make();
    seed(backend);
    const store = backend.open();
    const result = repair({ eventStore: store });
    expect(result).toMatchObject({ status: "healthy" });
    expect(backend.rows(`SELECT event_seq FROM ${backend.events}`)).toHaveLength(4);
    expect(backend.rows(`SELECT * FROM ${backend.repairs}`)).toHaveLength(0);
  });

  it("a second repair after new appends keeps both quarantines", async () => {
    const backend = await make();
    seed(backend);
    tamperPayload(backend, 3);
    const store = backend.open();
    repair({ eventStore: store, now: () => "2026-11-20T00:00:00.000Z" });
    const log = createMemoryEventLog({ eventStore: store });
    add(log, "again 3");
    add(log, "again 4");
    backend.raw(`UPDATE ${backend.events} SET payload_json = replace(payload_json, 'again 3', 'EVIL again') WHERE event_seq = 3`);
    const second = repair({ eventStore: store, now: () => "2026-11-20T00:05:00.000Z" });
    expect(second).toMatchObject({ status: "repaired", dropped: { fromSeq: 3, toSeq: 4, events: 2 } });
    expect(backend.rows(`SELECT * FROM ${backend.quarantine}`)).toHaveLength(3);
    expect(backend.rows(`SELECT * FROM ${backend.repairs}`)).toHaveLength(2);
  });
});
