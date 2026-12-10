/**
 * Lens round 2 (security), the P3 items of the redaction-durability follow-up:
 *  (a) a damaged clear sidecar fails with a value-free error, not a SyntaxError that quotes record text;
 *  (b) a read-log rewrite temp (`<file>.reads.jsonl.<pid>.tmp`) a dead process left is swept like the document and sidecar temps;
 *  (c) repeated failures of a repair's second step write one entry per distinct repair, not one per attempt;
 *  (d) a directory named like a sidecar temp does not make every locked step reject;
 *  (e) a tombstone that changes nothing publishes nothing (the sealed document keeps its bytes and IV).
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ sidecarRename: 0 }));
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

const { FileMemoryStore } = await import("./stores/memory.js");
const { memoryParkedIds } = await import("./stores/memory-tombstones.js");
type Store = InstanceType<typeof FileMemoryStore>;

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.sidecarRename = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_51";
const BO = "Bo keeps the spare key ERASURE_CANARY_52";
const CY = "Cy hides the boathouse key ERASURE_CANARY_53";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

async function fresh(options: object = { encryption: false }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-durability-p3-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, sidecar: `${file}.tombstones.json`, open: () => new FileMemoryStore(file, { embedder: null, ...options }) };
}

describe("P3-a: a damaged clear sidecar beside a sealed store fails without quoting record text", () => {
  it("P3-a: the error of a sidecar that does not parse holds no canary, in its message, its name or its stack", async () => {
    const at = await fresh({}); // a sealed store refuses the file; a store that writes clear text moves it aside (memory-tombstones-r2-damaged-sidecar.test.ts)
    const store = at.open();
    await store.put({ ...base, content: ANA, tags: [] });
    await writeFile(at.sidecar, "Ana waters the ferns, keeper of ERASURE_CANARY_51\n", { mode: 0o600 }); // damaged: record text where JSON should be (a JSON.parse SyntaxError quotes its first characters)
    const error = await at.open().listTombstones().then(() => undefined, (caught: unknown) => caught);
    expect(error, "a damaged sidecar is loud").toBeInstanceOf(Error);
    const text = `${(error as Error).name} ${(error as Error).message} ${(error as Error).stack ?? ""} ${JSON.stringify(error)} ${String((error as { cause?: unknown }).cause ?? "")}`;
    expect(text).not.toContain("ERASURE_CANARY");
    expect(text).not.toContain("Ana wate");
  });
});

describe("P3-b: a read-log rewrite temp a dead process left", () => {
  it("P3-b: the next locked write removes `<file>.reads.jsonl.<dead pid>.tmp` and leaves a live pid's temp and other names", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA, tags: [] });
    const child = spawn(process.execPath, ["-e", ""]);
    const deadPid = child.pid!;
    await new Promise((resolve) => child.on("exit", resolve));
    const dead = `${at.file}.reads.jsonl.${deadPid}.tmp`;
    const live = `${at.file}.reads.jsonl.${process.ppid}.tmp`; // a live process other than this one
    const other = `${at.file}.reads.jsonl.notes`;
    await writeFile(dead, `${JSON.stringify({ ids: ["mem_erased"], text: "ERASURE_CANARY_51" })}\n`, { mode: 0o600 }); // an erased raw id, as a killed rewrite leaves it
    await writeFile(live, "synthetic, no record text\n");
    await writeFile(other, "synthetic, no record text\n");
    await at.open().put({ ...base, content: BO, tags: [] }); // a locked write
    expect(existsSync(dead), "the dead process's rewrite temp is swept").toBe(false);
    expect(existsSync(live), "a live process's temp stays").toBe(true);
    expect(existsSync(other)).toBe(true);
  });
});

/** Ana parked, Bo live and parked (a restore whose second step failed). */
async function liveAndParked() {
  const at = await fresh();
  const store = at.open();
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
  await store.tombstone(ana.id, { reason: "decay-eviction" });
  await store.tombstone(bo.id, { reason: "decay-eviction" });
  inject.sidecarRename = 1;
  await expect(store.restore(bo.id)).rejects.toMatchObject({ code: "MEM_TOMBSTONE_RESTORE_PARTIAL" });
  inject.sidecarRename = 0;
  return { ...at, ana, bo };
}

describe("P3-c: one entry per distinct repair", () => {
  it("P3-c: three opens whose repair's second step fails, then one that succeeds, write exactly one value-free entry", async () => {
    const at = await liveAndParked();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      inject.sidecarRename = 1;
      await expect(at.open().listTombstones()).rejects.toThrow(/injected EIO on the sidecar rename/);
    }
    const reopened = at.open();
    await reopened.listTombstones();
    expect(memoryParkedIds(reopened).has(at.bo.id)).toBe(false);
    const entries = (await reopened.listOperations()).filter((op) => op.metadata?.op === "parked_copy_repair");
    expect(entries.map((entry) => ({ reason: entry.metadata?.reason, count: entry.metadata?.count }))).toEqual([{ reason: "live_wins", count: 1 }]);
  });

  it("P3-c-again: a second, distinct repair of the same id (tombstoned and restored again) writes its own entry", async () => {
    const at = await liveAndParked();
    await at.open().listTombstones(); // the first repair
    const store = at.open();
    await store.tombstone(at.bo.id, { reason: "decay-eviction" });
    inject.sidecarRename = 1;
    await expect(store.restore(at.bo.id)).rejects.toMatchObject({ code: "MEM_TOMBSTONE_RESTORE_PARTIAL" });
    inject.sidecarRename = 0;
    const reopened = at.open();
    await reopened.listTombstones(); // the second repair
    const entries = (await reopened.listOperations()).filter((op) => op.metadata?.op === "parked_copy_repair");
    expect(entries.map((entry) => entry.metadata?.reason)).toEqual(["live_wins", "live_wins"]);
  });
});

describe("P3-d: a directory named like a sidecar temp", () => {
  it("P3-d: a directory `<sidecar>.<16 hex>` does not make a locked step reject, and it stays", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const directory = `${at.sidecar}.0123456789abcdef`;
    await mkdir(directory);
    await writeFile(path.join(directory, "keep.txt"), "synthetic, no record text\n");
    const reopened = at.open();
    expect((await reopened.listTombstones()).map((entry) => entry.id)).toEqual([ana.id]);
    const cy = await reopened.put({ ...base, content: CY, tags: [] });
    expect(await reopened.tombstone(cy.id, { reason: "decay-eviction" })).toBeDefined();
    expect(existsSync(path.join(directory, "keep.txt"))).toBe(true);
  });
});

describe("P3-e: a tombstone that changes nothing publishes nothing", () => {
  it("P3-e: a tombstone of an absent id, and one an onlyIf refuses, leave the sealed document's bytes as they were", async () => {
    const at = await fresh({});
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    const before = await readFile(at.file, "utf8");
    expect(await at.open().tombstone("mem_absent", { reason: "decay-eviction" })).toBeUndefined();
    expect(await readFile(at.file, "utf8"), "an absent id re-sealed nothing").toBe(before);
    expect(await at.open().tombstone(ana.id, { reason: "decay-eviction", onlyIf: () => false })).toBeUndefined();
    expect(await readFile(at.file, "utf8"), "a refused onlyIf re-sealed nothing").toBe(before);
    expect(await at.open().get(ana.id)).toBeDefined();
  });
});
