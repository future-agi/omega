import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { KuzuLocalMemoryStore } from "./backends/memory-kuzu-local.js";
import { SqliteVectorMemoryStore } from "./backends/memory-sqlite-vector.js";
import { TrajectDbMemoryStore } from "./backends/memory-trajectdb.js";
import { evictDecayedMemories } from "./memory-decay-eviction.js";
import { runMemoryMaintenance, runMemoryMaintenanceIfDue } from "./memory-maintenance.js";
import type { MemoryStore } from "./stores/memory.js";
import { MemoryTombstoneUnsupportedError, supportsMemoryTombstones } from "./stores/memory-tombstones.js";

const DAY = 24 * 60 * 60 * 1000;
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

/** A fake `kuzu` module: each path is a file holding JSON tables, so a rebuild is observable on disk. */
function fakeKuzu() {
  const statements: { path: string; text: string }[] = [];
  class Database {
    readonly tables: Record<string, Record<string, unknown>[]>;
    constructor(readonly path: string) {
      this.tables = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
      this.flush();
    }
    flush() {
      writeFileSync(this.path, JSON.stringify(this.tables));
    }
    async close() {
      this.flush();
    }
  }
  class Connection {
    constructor(private readonly db: Database) {}
    private result(rows: Record<string, unknown>[]) {
      return { getAll: async () => rows, close() {} };
    }
    async query(text: string) {
      statements.push({ path: this.db.path, text });
      const create = /CREATE NODE TABLE (?:IF NOT EXISTS )?(\w+)/.exec(text);
      if (create) this.db.tables[create[1]!] ??= [];
      if (text.startsWith("CALL show_tables")) return this.result(Object.keys(this.db.tables).map((name) => ({ name })));
      const max = /MATCH \(r:(\w+)\) RETURN max/.exec(text);
      if (max) return this.result([{ m: Math.max(0, ...(this.db.tables[max[1]!] ?? []).map((r) => Number(r["seq"]))) }]);
      const all = /MATCH \(r:(\w+)\) RETURN r\.id AS id.*ORDER BY/.exec(text);
      if (all) return this.result([...(this.db.tables[all[1]!] ?? [])].sort((a, b) => Number(a["seq"]) - Number(b["seq"])).map((r) => ({ ...r })));
      this.db.flush();
      return this.result([]);
    }
    async prepare(text: string) {
      return text;
    }
    async execute(text: string, params: Record<string, unknown>) {
      statements.push({ path: this.db.path, text });
      const t = (name: string) => (this.db.tables[name] ??= []);
      let m: RegExpExecArray | null;
      if ((m = /^MERGE \(r:(\w+) \{id: \$id\}\)/.exec(text))) {
        const rows = t(m[1]!);
        const at = rows.findIndex((r) => r["id"] === params["id"]);
        if (at >= 0) rows[at]!["document"] = params["document"];
        else rows.push({ id: params["id"], seq: params["seq"], document: params["document"] });
        this.db.flush();
        return this.result([]);
      }
      if ((m = /^MATCH \(r:(\w+) \{id: \$id\}\) RETURN count/.exec(text))) return this.result([{ n: t(m[1]!).filter((r) => r["id"] === params["id"]).length }]);
      if ((m = /^MATCH \(r:(\w+) \{id: \$id\}\) RETURN r.seq/.exec(text))) return this.result(t(m[1]!).filter((r) => r["id"] === params["id"]).map((r) => ({ seq: r["seq"] })));
      if ((m = /^MATCH \(r:(\w+) \{id: \$id\}\) DELETE/.exec(text))) {
        this.db.tables[m[1]!] = t(m[1]!).filter((r) => r["id"] !== params["id"]);
        this.db.flush();
        return this.result([]);
      }
      if ((m = /^MATCH \(v:(\w+)\) WHERE v.id = \$id DELETE/.exec(text))) {
        this.db.tables[m[1]!] = t(m[1]!).filter((r) => r["id"] !== params["id"]);
        this.db.flush();
        return this.result([]);
      }
      if ((m = /^MATCH \(r:(\w+)\) RETURN r.id AS id/.exec(text))) return this.result(t(m[1]!).map((r) => ({ ...r })));
      if ((m = /^MATCH \(v:(\w+)\) RETURN/.exec(text))) return this.result(t(m[1]!).map((r) => ({ ...r })));
      if ((m = /^CREATE \(:(\w+) /.exec(text))) {
        t(m[1]!).push({ ...params });
        this.db.flush();
        return this.result([]);
      }
      throw new Error(`unhandled statement: ${text}`);
    }
    async close() {}
  }
  return { statements, loadModule: async () => ({ Database, Connection }) };
}


const operational = { omegaRetentionClass: "operational" } as const;
const record = (content: string) => ({ scope: "agent" as const, kind: "semantic" as const, agentId: "a1", content, tags: [], importance: 0.5, metadata: operational });

/** One refusal: both entry points throw the named error, the automatic caller skips, and every record is still there, whole. */
async function expectRefusalDeletesNothing(store: MemoryStore, contents: readonly string[]) {
  expect(supportsMemoryTombstones(store)).toBe(false);
  const before = (await store.list()).map((r) => `${r.id}|${r.content}`).sort();
  expect(before).toHaveLength(contents.length);
  const farFuture = () => new Date(Date.now() + 400 * DAY).toISOString();
  await expect(evictDecayedMemories(store, { now: farFuture })).rejects.toBeInstanceOf(MemoryTombstoneUnsupportedError);
  await expect(runMemoryMaintenance(store, { now: farFuture })).rejects.toMatchObject({ code: "MEM_TOMBSTONE_UNSUPPORTED" });
  expect(await runMemoryMaintenanceIfDue(store, { now: farFuture })).toEqual({ ran: false, reason: "unsupported" });
  expect((await store.list()).map((r) => `${r.id}|${r.content}`).sort()).toEqual(before);
}

describe("eviction refuses on a backend with no tombstone layer, and deletes nothing", () => {
  it("vector family: SqliteVectorMemoryStore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-unsupported-vector-"));
    dirs.push(dir);
    const store = await SqliteVectorMemoryStore.open(join(dir, "mem.db"), { embedder: null } as never);
    await store.put(record("stale vector lesson one"));
    await store.put(record("stale vector lesson two"));
    await expectRefusalDeletesNothing(store, ["one", "two"]);
    await store.close();
  });

  it("TrajectDB files: TrajectDbMemoryStore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-unsupported-trajectdb-"));
    dirs.push(dir);
    const store = await TrajectDbMemoryStore.open(join(dir, "mem.tedge"), { embedder: null });
    await store.put(record("stale vector lesson one"));
    await store.put(record("stale vector lesson two"));
    await expectRefusalDeletesNothing(store, ["one", "two"]);
    await store.close();
  });

  it("graph family: KuzuLocalMemoryStore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-unsupported-graph-"));
    dirs.push(dir);
    const fake = fakeKuzu();
    const store = await KuzuLocalMemoryStore.open(join(dir, "db"), { loadModule: fake.loadModule as never, embedder: null });
    await store.put(record("stale graph lesson one"));
    await store.put(record("stale graph lesson two"));
    await expectRefusalDeletesNothing(store, ["one", "two"]);
    expect(existsSync(join(dir, "db"))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});
