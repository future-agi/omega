import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KuzuLocalMemoryStore } from "./memory-kuzu-local.js";
import { verifiablyDeleteMemory } from "../memory-deletion.js";

/** A fake `kuzu` module: each path is a file holding JSON tables, so a rebuild is observable on disk. */
function fakeKuzu(options: { failCopy?: boolean; foreign?: string[] } = {}) {
  const statements: { path: string; text: string }[] = [];
  class Database {
    readonly tables: Record<string, Record<string, unknown>[]>;
    constructor(readonly path: string) {
      this.tables = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
      for (const name of options.foreign ?? []) this.tables[name] ??= [];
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
        if (options.failCopy && this.db.path.endsWith(".rebuild")) throw new Error("copy failed");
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

const dir = () => mkdtempSync(join(tmpdir(), "kuzu-erasure-"));
const put = (s: KuzuLocalMemoryStore, content: string) => s.put({ scope: "agent", kind: "semantic", agentId: "a", content, tags: [], importance: 0.5 });

describe("KuzuLocalMemoryStore erasure rebuild (fake kuzu module)", () => {
  it("rebuilds from the surviving rows, swaps the files, and the secret is gone from them", async () => {
    const path = join(dir(), "db");
    const fake = fakeKuzu();
    const store = await KuzuLocalMemoryStore.open(path, { loadModule: fake.loadModule as never, embedder: null });
    const gone = await put(store, "SECRET-TOKEN-XYZ");
    await put(store, "keeps");
    const receipt = await verifiablyDeleteMemory(store, gone.id);
    // Physical cleanup succeeds, but this adapter exposes no audit-redaction capability.
    expect(receipt.verified).toBe(false);
    expect(receipt.auditContentResidual).toBe(true);
    expect(receipt.physicalResidual).toBe(false);
    expect(readFileSync(path, "utf8")).not.toContain("SECRET-TOKEN-XYZ");
    expect((await store.list()).map((r) => r.content)).toEqual(["keeps"]);
    expect(existsSync(`${path}.rebuild`)).toBe(false);
    rmSync(path, { force: true });
  });

  it("scrubOnDelete:false leaves the receipt unverified", async () => {
    const fake = fakeKuzu();
    const store = await KuzuLocalMemoryStore.open(join(dir(), "db"), { loadModule: fake.loadModule as never, embedder: null, scrubOnDelete: false });
    const gone = await put(store, "x");
    const receipt = await verifiablyDeleteMemory(store, gone.id);
    expect(receipt.physicalResidual).toBe(true);
    expect(receipt.verified).toBe(false);
  });

  it("a failing copy throws, flags residue and keeps the original database intact", async () => {
    const path = join(dir(), "db");
    const fake = fakeKuzu({ failCopy: true });
    const store = await KuzuLocalMemoryStore.open(path, { loadModule: fake.loadModule as never, embedder: null });
    const a = await put(store, "a");
    await put(store, "b");
    await expect(store.delete(a.id)).rejects.toThrow(/copy failed/);
    expect(store.physicalErasureResidual()).toBe(true);
    expect(readFileSync(path, "utf8")).toContain('content\\":\\"b\\"');
    expect(existsSync(`${path}.rebuild`)).toBe(false);
  });

  it("does not rebuild a database that holds another store's or a user table, and reports residue", async () => {
    const path = join(dir(), "db");
    const fake = fakeKuzu({ foreign: ["Mine", "GlobexRecord"] });
    const store = await KuzuLocalMemoryStore.open(path, { loadModule: fake.loadModule as never, embedder: null });
    const gone = await put(store, "a");
    const receipt = await verifiablyDeleteMemory(store, gone.id);
    expect(receipt.physicalResidual).toBe(true);
    expect(receipt.verified).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")))).toEqual(expect.arrayContaining(["Mine", "GlobexRecord"]));
    expect(fake.statements.some((s) => s.path.endsWith(".rebuild"))).toBe(false);
  });

  it("a delete of an unknown id does not rebuild", async () => {
    const fake = fakeKuzu();
    const store = await KuzuLocalMemoryStore.open(join(dir(), "db"), { loadModule: fake.loadModule as never, embedder: null });
    await put(store, "a");
    expect(await store.delete("nope")).toBe(false);
    expect(fake.statements.some((s) => s.path.endsWith(".rebuild"))).toBe(false);
  });

  it("recovers a finished rebuild left beside a missing database after a crash", async () => {
    const path = join(dir(), "db");
    writeFileSync(`${path}.rebuild`, JSON.stringify({ OmegaRecord: [{ id: "r1", seq: 1, document: JSON.stringify({ id: "r1", scope: "agent", kind: "semantic", agentId: "a", content: "survivor", tags: [], importance: 0.5, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }) }], OmegaVector: [] }));
    const store = await KuzuLocalMemoryStore.open(path, { loadModule: fakeKuzu().loadModule as never, embedder: null });
    expect((await store.list()).map((r) => r.content)).toEqual(["survivor"]);
  });
});
