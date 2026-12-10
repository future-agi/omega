/**
 * R3 durability line, L1 (P2, fi-security): a posture rewrite of the tombstone sidecar (clear text to sealed, here) removes a parked copy through the
 * parked repair. The sidecar was rewritten, or unlinked, inside the locked step before the document holding the `parked_copy_repair` entry was
 * published, so a failed publish or a kill after the unlink lost the copy with no entry. The copy goes only once its entry is in a published document.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ sidecarUnlink: 0, sidecarRename: 0, documentRename: 0, documentPasses: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // The sidecar's removal (the last parked copy) fails with EIO the next `sidecarUnlink` times; its publish fails the next `sidecarRename` times.
    unlinkSync: (target: string) => {
      if (inject.sidecarUnlink > 0 && String(target).endsWith(".tombstones.json")) {
        inject.sidecarUnlink -= 1;
        throw Object.assign(new Error("injected EIO on the sidecar removal"), { code: "EIO" });
      }
      return actual.unlinkSync(target);
    },
    renameSync: (from: string, to: string) => {
      if (inject.sidecarRename > 0 && to.endsWith(".tombstones.json")) {
        inject.sidecarRename -= 1;
        throw Object.assign(new Error("injected EIO on the sidecar rename"), { code: "EIO" });
      }
      return actual.renameSync(from, to);
    }
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // The record document's publish fails with EIO `documentRename` times, after `documentPasses` publishes that land.
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (inject.documentRename > 0 && String(to).endsWith("memory.json")) {
        if (inject.documentPasses > 0) { inject.documentPasses -= 1; return actual.rename(from, to); }
        inject.documentRename -= 1;
        throw Object.assign(new Error("injected EIO on the document rename"), { code: "EIO" });
      }
      return actual.rename(from, to);
    }
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const { memoryParkedIds } = await import("./stores/memory-tombstones.js");
type Store = InstanceType<typeof FileMemoryStore>;

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.sidecarUnlink = 0; inject.sidecarRename = 0; inject.documentRename = 0; inject.documentPasses = 0; });

const BO = "Bo keeps the spare key ERASURE_CANARY_71";
const DEE = "Dee mends the net ERASURE_CANARY_72";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

/** A clear-text store with Bo live and parked (a restore whose second step failed): a store that seals brings the clear sidecar into its posture on its next write. */
async function sealedLiveAndParked() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r3-publish-order-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const sealed = new FileMemoryStore(file, { embedder: null, encryption: false });
  const bo = await sealed.put({ ...base, content: BO, tags: ["Bo"] });
  await sealed.tombstone(bo.id, { reason: "decay-eviction" });
  inject.sidecarUnlink = 1; // Bo is the only parked copy, so the restore's second step removes the sidecar
  await expect(sealed.restore(bo.id)).rejects.toMatchObject({ code: "MEM_TOMBSTONE_RESTORE_PARTIAL" });
  inject.sidecarUnlink = 0;
  const optedOut = () => new FileMemoryStore(file, { embedder: null, migratePlaintext: true }); // seals the document and, in the same step, the sidecar
  expect(memoryParkedIds(optedOut()).has(bo.id), "the state under test: Bo is live and parked").toBe(true);
  return { dir, file, bo, optedOut };
}

/** The value-free repair entries of the log, as reasons and counts. */
async function repairEntries(store: Store) {
  const entries = (await store.listOperations()).filter((op) => op.metadata?.op === "parked_copy_repair");
  for (const entry of entries) expect(JSON.stringify(entry)).not.toContain("ERASURE_CANARY");
  return entries.map((entry) => ({ reason: entry.metadata?.reason, count: entry.metadata?.count }));
}

/** The invariant: a parked copy that is gone has its entry in the published document. */
async function expectNoCopyWithoutEntry(reopened: Store, file: string) {
  const parked = existsSync(`${file}.tombstones.json`); // Bo is the only parked copy: the sidecar is there while it is held (read without a locked open, which would repair)
  const entries = await repairEntries(reopened);
  if (!parked) expect(entries, "the copy is gone, so its entry is published").toEqual([{ reason: "live_wins", count: 1 }]);
}

describe("R3-L1: the parked copy goes only once its repair entry is published", () => {
  it("a posture rewrite whose document publish fails leaves the copy or its entry", async () => {
    const held = await sealedLiveAndParked();
    const store = held.optedOut();
    inject.documentPasses = 1; // the document's identity publish lands (a sealed sidecar is bound to it); the step's own publish fails
    inject.documentRename = 1;
    await expect(store.put({ ...base, content: DEE, tags: [] })).rejects.toBeDefined();
    inject.documentRename = 0;
    inject.documentPasses = 0;
    await expectNoCopyWithoutEntry(held.optedOut(), held.file);
  });

  it("a posture rewrite that completes leaves the copy removed with one entry", async () => {
    const held = await sealedLiveAndParked();
    await held.optedOut().put({ ...base, content: DEE, tags: [] });
    const reopened = held.optedOut();
    expect(memoryParkedIds(reopened).has(held.bo.id)).toBe(false);
    expect(await repairEntries(reopened)).toEqual([{ reason: "live_wins", count: 1 }]);
    expect((await reopened.list()).filter((record) => record.id === held.bo.id)).toHaveLength(1);
  });
});

function freshStoresUrl(dir: string): string {
  const outfile = path.join(dir, "stores-memory.mjs");
  const viteRequire = createRequire(createRequire(import.meta.url).resolve("vite"));
  const { buildSync } = viteRequire("esbuild") as typeof import("esbuild");
  buildSync({ entryPoints: [path.join(process.cwd(), "src", "stores/memory.ts")], outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent", packages: "external" });
  return pathToFileURL(outfile).href;
}

describe("R3-L1: a real SIGKILL after the sidecar unlink", () => {
  it("a child killed right after it unlinks the sidecar leaves the copy or its published entry", { timeout: 120_000 }, async () => {
    const held = await sealedLiveAndParked();
    const bundleDir = await mkdtemp(path.join(tmpdir(), "omega-r3-publish-order-bundle-"));
    dirs.push(bundleDir);
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { FileMemoryStore } = await import(${JSON.stringify(freshStoresUrl(bundleDir))});
      const store = new FileMemoryStore(process.argv[1], { embedder: null, migratePlaintext: true });
      const unlink = fs.unlinkSync;
      fs.unlinkSync = (target, ...rest) => { const done = unlink(target, ...rest); if (String(target).endsWith(".tombstones.json")) process.kill(process.pid, "SIGKILL"); return done; };
      syncBuiltinESMExports();
      await store.put({ scope: "workspace", workspaceId: "w", kind: "semantic", importance: 0.5, metadata: { omegaRetentionClass: "operational" }, content: ${JSON.stringify(DEE)}, tags: [] });
      console.log("not killed");
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, held.file], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => { err += String(chunk); });
    const signal = await new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, killed) => resolve(killed)));
    expect(signal, err).toBe("SIGKILL");
    await expectNoCopyWithoutEntry(held.optedOut(), held.file);
  });
});
