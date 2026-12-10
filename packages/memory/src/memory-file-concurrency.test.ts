/**
 * FileMemoryStore under concurrent put/delete and under a crash. One JSON document, several store
 * instances (and OS processes) racing on it: every acknowledged put that was not deleted must survive,
 * every acknowledged delete must stay deleted, the document must always parse, and a process killed in the
 * middle of a snapshot restore must leave the OLD state or the NEW state, never a mix or a torn file.
 */
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";

/** Bundle the CURRENT source of the store for a child process, so the cross-process cases never run a stale `dist`. */
function freshStoresUrl(dir: string): string {
  const outfile = join(dir, "stores-memory.mjs");
  // esbuild is not a direct dependency; take the copy vite (vitest's bundler) resolves.
  const viteRequire = createRequire(createRequire(import.meta.url).resolve("vite"));
  const { buildSync } = viteRequire("esbuild") as typeof import("esbuild");
  buildSync({ entryPoints: [join(process.cwd(), "src", "stores", "memory.ts")], outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent", packages: "external" });
  return pathToFileURL(outfile).href;
}

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "omega-fconc-"));
  dirs.push(d);
  return d;
}
const note = (content: string) => ({ scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, content, tags: [], importance: 0.5 });

describe("concurrent put and delete on one file", () => {
  it("keeps every acknowledged put that was not deleted and drops every acknowledged delete (3 instances, interleaved)", { timeout: 60_000 }, async () => {
    const file = join(await tmp(), "mem.json");
    const stores = [new FileMemoryStore(file, { encryption: false }), new FileMemoryStore(file, { encryption: false }), new FileMemoryStore(file, { encryption: false })];
    const kept = new Set<string>();
    const erased = new Set<string>();
    await Promise.all(
      stores.map(async (store, s) => {
        for (let i = 0; i < 12; i += 1) {
          const a = await store.put(note(`s${s}-keep-${i}`));
          kept.add(a.id);
          const b = await store.put(note(`s${s}-drop-${i}`));
          // delete through ANOTHER instance than the writer
          const other = stores[(s + 1) % stores.length]!;
          expect(await other.delete(b.id)).toBe(true);
          erased.add(b.id);
        }
      })
    );
    const final = new FileMemoryStore(file, { encryption: false });
    const ids = new Set((await final.list()).map((r) => r.id));
    for (const id of kept) expect(ids.has(id), `kept ${id}`).toBe(true);
    for (const id of erased) expect(ids.has(id), `erased ${id}`).toBe(false);
    expect(ids.size).toBe(kept.size);
    JSON.parse(await readFile(file, "utf8"));
    expect((await readdir(join(file, ".."))).filter((n) => n.endsWith(".tmp") || n.endsWith(".lock"))).toEqual([]);
  });

  it("two deletes of one id: exactly one reports true", async () => {
    const file = join(await tmp(), "mem.json");
    const a = new FileMemoryStore(file, { encryption: false });
    const b = new FileMemoryStore(file, { encryption: false });
    const rec = await a.put(note("only once"));
    const results = await Promise.all([a.delete(rec.id), b.delete(rec.id), a.delete(rec.id)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await a.list()).toEqual([]);
  });

  it("a put racing the delete of a DIFFERENT record loses neither effect (loop)", async () => {
    for (let round = 0; round < 10; round += 1) {
      const file = join(await tmp(), "mem.json");
      const a = new FileMemoryStore(file, { encryption: false });
      const b = new FileMemoryStore(file, { encryption: false });
      const victim = await a.put(note(`victim ${round}`));
      const [created, removed] = await Promise.all([b.put(note(`new ${round}`)), a.delete(victim.id)]);
      expect(removed).toBe(true);
      const ids = (await new FileMemoryStore(file, { encryption: false }).list()).map((r) => r.id);
      expect(ids).toEqual([created.id]);
    }
  });

  it("two OS processes writing and deleting the same file lose nothing", { timeout: 90_000 }, async () => {
    const dir = await tmp();
    const file = join(dir, "mem.json");
    const storesUrl = freshStoresUrl(dir);
    const script = `
      import { FileMemoryStore } from ${JSON.stringify(storesUrl)};
      const [file, tag] = process.argv.slice(1);
      const store = new FileMemoryStore(file, { encryption: false });
      const kept = [];
      for (let i = 0; i < 10; i += 1) {
        const k = await store.put({ scope: "workspace", workspaceId: "w", kind: "semantic", content: tag + "-keep-" + i, tags: [], importance: 0.5 });
        const d = await store.put({ scope: "workspace", workspaceId: "w", kind: "semantic", content: tag + "-drop-" + i, tags: [], importance: 0.5 });
        if (!(await store.delete(d.id))) throw new Error("delete reported false");
        kept.push(k.id);
      }
      console.log(JSON.stringify(kept));
    `;
    const run = (tag: string) =>
      new Promise<string[]>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, file, tag], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.on("data", (c) => (out += c));
        child.stderr.on("data", (c) => (err += c));
        child.on("exit", (code) => (code === 0 ? resolve(JSON.parse(out.trim()) as string[]) : reject(new Error(`child ${tag} exited ${code}: ${err.slice(0, 400)}`))));
      });
    const [one, two] = await Promise.all([run("p1"), run("p2")]);
    const ids = new Set((await new FileMemoryStore(file, { encryption: false }).list()).map((r) => r.id));
    expect(ids.size).toBe(20);
    for (const id of [...one, ...two]) expect(ids.has(id)).toBe(true);
  });
});

describe("a crash in the middle of a snapshot restore", () => {
  it("leaves the old state or the new state, never a torn document (SIGKILL at varied moments; a killed lock holder is broken after the 10 s stale window)", { timeout: 150_000 }, async () => {
    const dir = await tmp();
    const file = join(dir, "mem.json");
    const old = new FileMemoryStore(file, { encryption: false });
    for (let i = 0; i < 20; i += 1) await old.put(note(`old-${i} ${"x".repeat(200)}`));
    const oldIds = new Set((await old.list()).map((r) => r.id));
    const oldCopy = join(dir, "old-copy.json");
    await copyFile(file, oldCopy);
    const donor = new FileMemoryStore(join(dir, "donor.json"), { encryption: false });
    for (let i = 0; i < 150; i += 1) await donor.put(note(`new-${i} ${"y".repeat(400)}`));
    const bundlePath = join(dir, "bundle.json");
    await writeFile(bundlePath, JSON.stringify(await donor.exportSnapshot()));
    const newIds = new Set((await donor.list()).map((r) => r.id));
    const storesUrl = freshStoresUrl(dir);
    const script = `
      import { readFileSync } from "node:fs";
      import { FileMemoryStore } from ${JSON.stringify(storesUrl)};
      const [file, bundle] = process.argv.slice(1);
      const store = new FileMemoryStore(file, { encryption: false });
      console.log("ready");
      await store.restoreSnapshot(JSON.parse(readFileSync(bundle, "utf8")));
      console.log("done");
    `;
    const outcomes = { old: 0, new: 0 };
    for (const delay of [0, 40, 120, 300]) {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, file, bundlePath], { stdio: ["ignore", "pipe", "ignore"] });
      const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
      let ready!: () => void;
      const isReady = new Promise<void>((resolve) => (ready = resolve));
      child.stdout.on("data", (c) => { if (String(c).includes("ready")) ready(); });
      await Promise.race([isReady, exited]);
      await new Promise((r) => setTimeout(r, delay));
      child.kill("SIGKILL");
      await exited;
      const text = await readFile(file, "utf8");
      const parsed = JSON.parse(text) as { records?: { id: string }[] };
      const ids = new Set((parsed.records ?? []).map((r) => r.id));
      const isOld = ids.size === oldIds.size && [...oldIds].every((id) => ids.has(id));
      const isNew = ids.size === newIds.size && [...newIds].every((id) => ids.has(id));
      expect(isOld || isNew, `delay ${delay}: ${ids.size} records, neither old nor new`).toBe(true);
      if (isNew) outcomes.new += 1; else outcomes.old += 1;
      // the survivor is fully usable: lock not wedged, reads and writes work
      const probe = new FileMemoryStore(file, { encryption: false });
      const added = await probe.put(note("after crash"));
      expect(await probe.delete(added.id)).toBe(true);
      // back to the old state for the next round
      await copyFile(oldCopy, file);
    }
    expect(outcomes.old + outcomes.new).toBe(4);
  });
});
