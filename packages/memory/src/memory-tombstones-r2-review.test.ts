/**
 * Review of the durability-r2 change (security lens), confirmed P2: a step that drops the live copy of an id that is live and parked (a bundle
 * without it) leaves the id parked and not live; its earlier `record.*` entries hold its text, which ruling 4 keeps out of the log. The same
 * publish scrubs that text, as a tombstone's park does.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ sidecarRename: 0, documentRename: 0, documentPasses: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // The sidecar's publish fails with EIO the next `sidecarRename` times.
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
afterEach(() => { inject.sidecarRename = 0; inject.documentRename = 0; inject.documentPasses = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_121";
const BO = "Bo keeps the spare key ERASURE_CANARY_122";
const CY = "Cy hides the boathouse key ERASURE_CANARY_123";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

/** Ana parked, Bo live and parked (a restore whose second step failed), Cy live; a bundle that holds Bo and Cy, and one that holds Cy alone. */
async function liveAndParked() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r2-review-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const open = () => new FileMemoryStore(file, { embedder: null, encryption: false });
  const store = open();
  const cy = await store.put({ ...base, content: CY, tags: ["Cy"] });
  const withoutBo = await store.exportSnapshot(); // Cy alone
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
  await store.tombstone(ana.id, { reason: "decay-eviction" });
  const withBo = await store.exportSnapshot(); // Bo and Cy live
  await store.tombstone(bo.id, { reason: "decay-eviction" });
  await breakRestore(store, bo.id);
  expect(memoryParkedIds(open()).has(bo.id), "the state under test: Bo is live and parked").toBe(true);
  return { dir, file, open, ana, bo, cy, withBo, withoutBo };
}

/** A restore whose second step (the parked copy's removal) fails: the id is live and parked. */
async function breakRestore(store: Store, id: string): Promise<void> {
  inject.sidecarRename = 1;
  await expect(store.restore(id)).rejects.toMatchObject({ code: "MEM_TOMBSTONE_RESTORE_PARTIAL" });
  inject.sidecarRename = 0;
}

describe("R2-review: a restore that drops the live copy of a live and parked id scrubs its log text", () => {
  it("R2-review-parked-only: after a restore whose bundle lacks Bo, the log, an export and the document hold no text of Bo", async () => {
    const held = await liveAndParked();
    await held.open().restoreSnapshot(held.withoutBo);
    const reopened = held.open();
    expect(memoryParkedIds(reopened).has(held.bo.id), "Bo stays parked").toBe(true);
    expect(JSON.stringify(await reopened.listOperations()), "the log").not.toContain("ERASURE_CANARY_122");
    expect(JSON.stringify(await reopened.exportSnapshot()), "an export").not.toContain("ERASURE_CANARY_122");
    expect(await readFile(held.file, "utf8"), "the document").not.toContain("ERASURE_CANARY_122");
  });

  it("R2-review-guard: a restore whose bundle keeps Bo live keeps Bo's own history", async () => {
    const held = await liveAndParked();
    await held.open().restoreSnapshot(held.withBo);
    expect(JSON.stringify(await held.open().listOperations())).toContain("ERASURE_CANARY_122");
  });
});
