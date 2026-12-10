import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { exportPortableMemoryBundleFromStore, importPortableMemoryBundle, verifiablyDeleteMemory, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Ruling 3: an erased id never comes back. A bundle exported before a verified erase must not bring the record back through
// restoreSnapshot or a portable import, in the same process, after a reopen, or after a crash. The names are synthetic.

const ANA = "Ana keeps ERASURE_CANARY_1";
const BO = "Bo keeps a plain note";
const CY = "Cy keeps another note";
const ADMIN = { userId: "platform-admin" } as const;

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

const put = (store: SqliteMemoryStore, content: string, extra: Record<string, unknown> = {}) =>
  store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5, ...extra });

async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-erased-list-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("SqliteMemoryStore keeps an erased-id list (ruling 3)", () => {
  it("refuses to restore a bundle exported before the erase, and writes nothing", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      await put(store, BO);
      const ana = await put(store, ANA);
      await put(store, CY);
      const before: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot()));
      expect((await verifiablyDeleteMemory(store, ana.id)).verified).toBe(true);
      const held = JSON.stringify([await store.list(), await store.listOperations()]);

      const refusal = await store.restoreSnapshot(before).then(() => undefined, (error: unknown) => error);
      expect(refusal).toBeInstanceOf(Error);
      expect((refusal as Error).message).toMatch(/^Memory restore refused: 1 record id\(s\) were erased from this store \(.+\); nothing was restored\./);
      expect((refusal as Error).message).not.toContain("ERASURE_CANARY_1");
      expect(JSON.stringify([await store.list(), await store.listOperations()])).toBe(held); // nothing written: records, log and the refusal itself
      expect((await store.list()).map((record) => record.content).sort()).toEqual([BO, CY]);
      store.close();
      expect(await filesContaining(dir, "ERASURE_CANARY_1")).toEqual([]);
    });
  });

  it("refuses a portable import of state exported before the erase", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      await put(store, BO);
      const ana = await put(store, ANA);
      const portable = JSON.parse(JSON.stringify(await exportPortableMemoryBundleFromStore(store, { exporterId: "erased-list-test" })));
      expect((await verifiablyDeleteMemory(store, ana.id)).verified).toBe(true);

      const result = await importPortableMemoryBundle(portable, store);
      expect([result.refused, result.imported, result.erasedRecordIds]).toEqual([true, 0, [ana.id]]);
      expect((await store.list()).map((record) => record.content)).toEqual([BO]);
      store.close();
      expect(await filesContaining(dir, "ERASURE_CANARY_1")).toEqual([]);
    });
  });

  it("still refuses after the store is closed and opened again", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await put(store, ANA);
      await put(store, BO);
      const before: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot()));
      expect((await verifiablyDeleteMemory(store, ana.id)).verified).toBe(true);
      store.close();

      const reopened = await SqliteMemoryStore.open(join(dir, "mem.db"));
      await expect(reopened.restoreSnapshot(before)).rejects.toThrow(/Memory restore refused: 1 record id\(s\) were erased from this store/);
      expect((await reopened.list()).map((record) => record.content)).toEqual([BO]);
      reopened.close();
      expect(await filesContaining(dir, "ERASURE_CANARY_1")).toEqual([]);
    });
  });

  it("matches the list by id alone: the same id under another org is blocked too (r4)", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
      const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: ANA, tags: [], importance: 0.5 });
      await store.put({ scope: "user", orgId: "acme", ownerId: "bo", content: BO, tags: [], importance: 0.5 });
      const acme: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot({ includeOperations: false }))); // the bundle carries no log: this test is about the record
      const globex: MemorySnapshotBundle = { ...acme, records: acme.records.map((record) => (record.id === ana.id ? { ...record, orgId: "globex", ownerId: "gus", content: "Gus keeps a plain note" } : record)) };
      expect(await store.delete(ana.id, { allTenants: true, actor: ADMIN, redactContent: true })).toBe(true);
      await store.redactMemoryOperations(ana.id);

      await expect(store.restoreSnapshot(acme, { actor: ADMIN })).rejects.toThrow(/Memory restore refused: 1 record id\(s\) were erased from this store/);
      expect((await store.list(undefined, { allTenants: true })).map((record) => record.id)).not.toContain(ana.id); // refused whole: nothing came back
      await expect(store.restoreSnapshot(globex, { actor: ADMIN, allowFingerprintMismatch: true, allowOrgRehome: true })).rejects.toThrow(/Memory restore refused: 1 record id\(s\) were erased from this store/); // a record id is the primary key: an orgId edit is still the erased record
      expect((await store.list(undefined, { allTenants: true })).map((record) => record.id)).not.toContain(ana.id);
      store.close();
      expect(await filesContaining(dir, "ERASURE_CANARY_1")).toEqual([]);
    });
  });

  it("keeps the list across a SIGKILL between the erase and close", { timeout: 120_000 }, async () => {
    await scratch(async (dir) => {
      const here = dirname(fileURLToPath(import.meta.url));
      const dbPath = join(dir, "mem.db"), bundlePath = join(dir, "pre-erase-bundle.json");
      const script = `
        import { writeFileSync } from "node:fs";
        const { SqliteMemoryStore } = await import(process.argv[1]);
        const store = await SqliteMemoryStore.open(process.argv[2]);
        const base = { scope: "agent", kind: "semantic", agentId: "a1", tags: [], importance: 0.5 };
        await store.put({ ...base, content: ${JSON.stringify(BO)} });
        const ana = await store.put({ ...base, content: ${JSON.stringify(ANA)} });
        writeFileSync(process.argv[3], JSON.stringify(await store.exportSnapshot()));
        await store.delete(ana.id, { redactContent: true });
        await store.redactMemoryOperations(ana.id);
        process.stdout.write("ERASED " + ana.id + "\\n");
        setInterval(() => {}, 1000); // never closes: the parent kills this process here
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, join(here, "..", "dist", "index.js"), dbPath, bundlePath], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      const erased = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`the child did not erase in time: ${stderr}`)), 60_000);
        child.stdout.on("data", (chunk) => {
          stdout += String(chunk);
          const match = /ERASED (\S+)/.exec(stdout);
          if (match) { clearTimeout(timer); resolve(match[1]!); }
        });
        child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`the child exited ${code}: ${stderr}`)); });
      });
      const exited = new Promise((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
      child.kill("SIGKILL");
      expect(await exited).toBe("SIGKILL");

      const bundle = JSON.parse(await readFile(bundlePath, "utf8")) as MemorySnapshotBundle;
      expect(bundle.records.map((record) => record.id)).toContain(erased);
      const reopened = await SqliteMemoryStore.open(dbPath);
      await expect(reopened.restoreSnapshot(bundle)).rejects.toThrow(/Memory restore refused: 1 record id\(s\) were erased from this store/);
      expect((await reopened.list()).map((record) => record.content)).toEqual([BO]);
      reopened.close();
      await writeFile(bundlePath, "");
      expect(await filesContaining(dir, "ERASURE_CANARY_1")).toEqual([]);
    });
  });
});
