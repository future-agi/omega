/**
 * R6 durability line, D1R-2: a file store pins its read log's identity (dev, ino) and the identity of the store directory at its first
 * read or append. When another store's valid read log takes the place of the store's own between two appends or two erases (a rename
 * onto the name, a hard link or a symlink at the name, or a swap of the whole store directory), no entry lands in the other store's log,
 * the store does not serve the other log's entries, the erase does not rewrite it, and the receipt is verified: false with
 * `read_log_outside_store`. Synthetic fixtures (Ana, Bo, Cy, Dee); canaries ERASURE_CANARY_<n>; no network.
 */
import { lstatSync, readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_65";
const BO = "Bo keeps the spare key ERASURE_CANARY_66";
const CY = "Cy feeds the cat ERASURE_CANARY_67";
const DEE = "Dee reads the meter ERASURE_CANARY_68";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;

type Entry = { readonly ids: readonly string[] };
type Store = FileMemoryStore & { readAccessLog(options?: Record<string, unknown>): Promise<Entry[]> };
const open = (file: string) => new FileMemoryStore(file, CLEAR as never) as Store;
const attempt = async (run: () => Promise<unknown>): Promise<void> => { try { await run(); } catch { /* a refusal is an outcome */ } };

/** Store A (Ana, Bo) and store B (Cy, Dee) in two dirs; each has read its records, so each has a read log. */
async function twoStores() {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-d1r-2-")));
  dirs.push(top);
  const dirA = path.join(top, "a"), dirB = path.join(top, "b");
  await mkdir(dirA);
  await mkdir(dirB);
  const fileA = path.join(dirA, "memory.json"), fileB = path.join(dirB, "memory.json");
  const a = open(fileA), b = open(fileB);
  const ana = await a.put({ ...base, content: ANA }), bo = await a.put({ ...base, content: BO });
  const cy = await b.put({ ...base, content: CY }), dee = await b.put({ ...base, content: DEE });
  await b.get(cy.id);
  await b.get(dee.id);
  return { top, dirA, dirB, fileA, fileB, a, readsA: `${fileA}.reads.jsonl`, readsB: `${fileB}.reads.jsonl`, ana: ana.id, bo: bo.id, cy: cy.id, dee: dee.id };
}
type At = Awaited<ReturnType<typeof twoStores>>;

/** The first operation of store A, which pins its read log: a read, or an erase. */
const firsts: ReadonlyArray<readonly [string, (at: At) => Promise<void>]> = [
  ["after a read", async (at) => { await at.a.get(at.ana); }],
  ["after an erase", async (at) => { await at.a.get(at.ana); const receipt = await verifiablyDeleteMemory(at.a, at.bo, FAST); expect(receipt.verified, "the erase before the swap is verified").toBe(true); }]
];

describe("R6 D1R-2: another store's read log renamed onto the store's read log name", () => {
  for (const [when, first] of firsts) {
    async function swapped() {
      const at = await twoStores();
      await first(at);
      await rename(at.readsB, at.readsA); // B's log (its inode) is now at A's name
      return { ...at, held: readFileSync(at.readsA, "utf8"), ino: lstatSync(at.readsA).ino };
    }

    it(`${when}: no entry lands in the other store's log`, async () => {
      const at = await swapped();
      await at.a.get(at.ana);
      expect(readFileSync(at.readsA, "utf8"), "the other store's log is byte-identical after a read of store A").toBe(at.held);
    });

    it(`${when}: readAccessLog does not serve the other store's entries`, async () => {
      const at = await swapped();
      const entries = await at.a.readAccessLog({ allTenants: true });
      expect(entries.some((entry) => entry.ids.includes(at.cy) || entry.ids.includes(at.dee)), "store A serves an entry of store B").toBe(false);
    });

    it(`${when}: the erase does not rewrite the other store's log and the receipt is not verified`, async () => {
      const at = await swapped();
      const receipt = await verifiablyDeleteMemory(at.a, at.ana, FAST);
      expect(readFileSync(at.readsA, "utf8"), "the other store's log is byte-identical after the erase").toBe(at.held);
      expect(lstatSync(at.readsA).ino, "the other store's log is not replaced by a rewrite").toBe(at.ino);
      expect(receipt.deleted, "the record is deleted").toBe(true);
      expect(receipt.verified, "a read log that is not the one the store pinned is a residual: the receipt is not verified").toBe(false);
      expect(receipt.physicalResidualReason, "the residual reason").toBe("read_log_outside_store");
    });
  }
});

describe("R6 D1R-2: a link to another store's read log at the store's read log name", () => {
  const plants: ReadonlyArray<readonly [string, (at: At) => Promise<void>]> = [
    ["a hard link", async (at) => { await rm(at.readsA); await link(at.readsB, at.readsA); }],
    ["a symlink", async (at) => { await rm(at.readsA); await symlink(at.readsB, at.readsA); }]
  ];
  for (const [name, plant] of plants) {
    it(`${name}: no entry lands in the other store's log and the receipt is not verified`, async () => {
      const at = await twoStores();
      await at.a.get(at.ana);
      await plant(at);
      const held = readFileSync(at.readsB, "utf8");
      await at.a.get(at.ana);
      expect(readFileSync(at.readsB, "utf8"), "the other store's log is byte-identical after a read of store A").toBe(held);
      const receipt = await verifiablyDeleteMemory(at.a, at.ana, FAST);
      expect(readFileSync(at.readsB, "utf8"), "the other store's log is byte-identical after the erase").toBe(held);
      expect(receipt.verified, "the receipt is not verified").toBe(false);
      expect((receipt as { physicalResidualReasons?: unknown }).physicalResidualReasons, "the residual reasons name the linked read log").toContain("read_log_outside_store");
      expect(receipt.physicalResidualReason, "the residual reason: a hard link is first hardlinked_store_file (F-B2 precedence)").toBe(name === "a hard link" ? "hardlinked_store_file" : "read_log_outside_store");
    });
  }
});

describe("R6 D1R-2: the store directory swapped for another store's directory", () => {
  it("no entry lands in the other store's log, and an erase does not report verified", async () => {
    const at = await twoStores();
    await at.a.get(at.ana);
    await rename(at.dirA, path.join(at.top, "a-moved"));
    await rename(at.dirB, at.dirA); // B's dir, with B's document and B's log, now sits at A's path
    const held = readFileSync(at.readsA, "utf8");
    await attempt(() => at.a.get(at.cy));
    await attempt(() => at.a.list());
    expect(readFileSync(at.readsA, "utf8"), "the other store's log is byte-identical after reads of store A").toBe(held);
    let verified: boolean | undefined;
    await attempt(async () => { verified = (await verifiablyDeleteMemory(at.a, at.cy, FAST)).verified; });
    expect(verified, "an erase through a swapped store dir does not report verified").not.toBe(true);
  });
});
