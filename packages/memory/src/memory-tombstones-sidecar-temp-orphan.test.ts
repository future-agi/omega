/**
 * F4 (security lens, rulings 1 and 4): a sidecar temp file (`<sidecar>.<16 hex>`) that a crash left between its write and its rename
 * is removed by the store's next locked open and by every locked write's temp sweep, so it does not outlive an erase. With
 * `encryption: false` such a temp holds clear text of a parked record. Only that exact name beside this store's sidecar is touched.
 * Synthetic fixtures (Ana, Cy); canaries ERASURE_CANARY_<n>.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sidecar-temp-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, sidecar: `${file}.tombstones.json` };
}

const ANA = "Ana waters the ferns";
const CY = "Cy hides the boathouse key ERASURE_CANARY_5";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const TEMP_NAME = /\.tombstones\.json\.[0-9a-f]{16}$/;

/** Every file in `dir` that holds `text`. */
async function filesHolding(dir: string, text: string): Promise<string[]> {
  const held: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(path.join(dir, name), "utf8")).includes(text)) held.push(name);
  return held;
}

describe("F4: an orphaned sidecar temp file is removed", () => {
  it("F4-sealed: the next locked open removes a sealed sidecar temp a crash left", async () => {
    const at = await fresh();
    const store = new FileMemoryStore(at.file, { embedder: null });
    const ana = await store.put({ ...base, content: ANA });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const temp = `${at.sidecar}.0123456789abcdef`;
    await writeFile(temp, await readFile(at.sidecar), { mode: 0o600 }); // the sealed bytes a crash leaves before the rename
    const reopened = new FileMemoryStore(at.file, { embedder: null });
    expect((await reopened.listTombstones()).map((entry) => entry.id)).toEqual([ana.id]);
    expect(existsSync(temp)).toBe(false);
  });

  it("F4-clear: a clear-text temp holding an ERASURE_CANARY does not outlive the erase, and only the exact temp name goes", async () => {
    const at = await fresh();
    const store = new FileMemoryStore(at.file, { embedder: null, encryption: false });
    const ana = await store.put({ ...base, content: ANA });
    const cy = await store.put({ ...base, content: CY });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await store.tombstone(cy.id, { reason: "decay-eviction" });
    const temp = `${at.sidecar}.fedcba9876543210`;
    await writeFile(temp, await readFile(at.sidecar), { mode: 0o600 }); // clear text of Cy, as a crash leaves it
    // Names that are not this store's sidecar temps stay.
    const keep = [`${at.sidecar}.0123456789abcde`, `${at.sidecar}.0123456789ABCDEF`, `${at.sidecar}.notes`, path.join(at.dir, "other.json.tombstones.json.0123456789abcdef")];
    for (const name of keep) await writeFile(name, "synthetic, no record text\n");
    expect(await verifiablyDeleteMemory(store, cy.id, { verifyAttempts: 1, verifyRetryDelayMs: 0 })).toMatchObject({ verified: true });
    const reopened = new FileMemoryStore(at.file, { embedder: null, encryption: false });
    expect((await reopened.listTombstones()).map((entry) => entry.id)).toEqual([ana.id]);
    expect(existsSync(temp)).toBe(false);
    for (const name of keep) expect(existsSync(name), name).toBe(true);
    expect(await filesHolding(at.dir, "ERASURE_CANARY")).toEqual([]);
  });

  it("F4-sweep: every locked write's temp sweep removes a sidecar temp too", async () => {
    const at = await fresh();
    const store = new FileMemoryStore(at.file, { embedder: null, encryption: false });
    await store.put({ ...base, content: ANA });
    const temp = `${at.sidecar}.00112233445566ff`;
    await writeFile(temp, `${CY}\n`, { mode: 0o600 });
    await store.put({ ...base, content: "Ana repots the fern" }); // a plain document write, no tombstone call
    expect(existsSync(temp)).toBe(false);
  });
});

/** Bundle the current source of the store for a child process, so the child does not run a stale `dist`. */
function freshStoresUrl(dir: string): string {
  const outfile = path.join(dir, "stores-memory.mjs");
  const viteRequire = createRequire(createRequire(import.meta.url).resolve("vite"));
  const { buildSync } = viteRequire("esbuild") as typeof import("esbuild");
  buildSync({ entryPoints: [path.join(process.cwd(), "src", "stores", "memory.ts")], outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent", packages: "external" });
  return pathToFileURL(outfile).href;
}

describe("F4: a real crash between the sidecar temp write and its rename", () => {
  it("F4-kill: a child process killed by SIGKILL inside the sidecar rename leaves a temp that the next locked open removes (no fs mocks in this process)", { timeout: 120_000 }, async () => {
    const at = await fresh();
    const bundleDir = await mkdtemp(path.join(tmpdir(), "omega-sidecar-temp-bundle-"));
    dirs.push(bundleDir);
    const storesUrl = freshStoresUrl(bundleDir);
    // The child parks Ana normally, then kills itself with SIGKILL when the store renames a temp onto the sidecar for Cy's tombstone.
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { FileMemoryStore } = await import(${JSON.stringify(storesUrl)});
      const [file] = process.argv.slice(1);
      const base = ${JSON.stringify(base)};
      const store = new FileMemoryStore(file, { embedder: null, encryption: false });
      const ana = await store.put({ ...base, content: ${JSON.stringify(ANA)} });
      const cy = await store.put({ ...base, content: ${JSON.stringify(CY)} });
      await store.tombstone(ana.id, { reason: "decay-eviction" });
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => { if (String(to).endsWith(".tombstones.json")) process.kill(process.pid, "SIGKILL"); return rename(from, to); };
      syncBuiltinESMExports();
      console.log(cy.id);
      await store.tombstone(cy.id, { reason: "decay-eviction" });
      console.log("not killed");
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, at.file], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (chunk) => { out += String(chunk); });
    child.stderr.on("data", (chunk) => { err += String(chunk); });
    const signal = await new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, killed) => resolve(killed)));
    expect(signal, `the child died by SIGKILL (${err})`).toBe("SIGKILL");
    expect(out).not.toContain("not killed");
    const cyId = out.trim().split("\n")[0]!;
    const temps = (await readdir(at.dir)).filter((name) => TEMP_NAME.test(name));
    expect(temps, "the crash left a sidecar temp").toHaveLength(1);
    expect(await readFile(path.join(at.dir, temps[0]!), "utf8")).toContain("ERASURE_CANARY_5");
    // The killed holder's lock is broken after the stale window; the next locked open then removes the temp.
    const reopened = new FileMemoryStore(at.file, { embedder: null, encryption: false });
    expect((await reopened.listTombstones()).map((entry) => entry.id)).not.toContain(cyId);
    expect((await readdir(at.dir)).filter((name) => TEMP_NAME.test(name))).toEqual([]);
    // Cy's tombstone did not publish: Cy is live once. Its erase leaves no ERASURE_CANARY anywhere in the store directory.
    expect((await reopened.get(cyId))?.content).toBe(CY);
    expect(await verifiablyDeleteMemory(reopened, cyId, { verifyAttempts: 1, verifyRetryDelayMs: 0 })).toMatchObject({ verified: true });
    expect(await filesHolding(at.dir, "ERASURE_CANARY")).toEqual([]);
  });
});
