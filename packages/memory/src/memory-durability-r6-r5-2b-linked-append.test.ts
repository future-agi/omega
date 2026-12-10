/**
 * R6 durability line, R5-2 follow-up: an append to a read log whose file has a second hard link is refused (no new entry lands in the
 * shared file), and the ring's trim rewrite does not replace or empty the store's own copy of a linked read log. The erase that
 * follows reports the linked read log as a residual (`read_log_outside_store`), verified: false.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { lstatSync, readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_63";
const BO = "Bo keeps the spare key ERASURE_CANARY_64";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
/** A small ring, so a run of reads reaches the trim rewrite (more than 5 + 1 lines). */
const SMALL = { embedder: null, selector: null, encryption: false, readLog: { maxEntries: 5 } } as const;

/** A store whose read log holds three entries (Ana, Bo, Ana) and a second hard link to that log, in the store dir or in another dir. */
async function linked(where: "store" | "outside") {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-r5-2b-")));
  dirs.push(top);
  const dir = path.join(top, "store"), outside = path.join(top, "outside");
  await mkdir(dir);
  await mkdir(outside);
  const file = path.join(dir, "memory.json"), reads = `${file}.reads.jsonl`;
  const store = new FileMemoryStore(file, SMALL as never);
  const ana = await store.put({ ...base, content: ANA });
  const bo = await store.put({ ...base, content: BO });
  await store.get(ana.id);
  await store.get(bo.id);
  await store.get(ana.id);
  const other = path.join(where === "store" ? dir : outside, "kept-reads.log");
  await link(reads, other);
  const held = readFileSync(reads, "utf8");
  expect(held.split("\n").filter((line) => line !== "")).toHaveLength(3);
  return { store, reads, other, held, ino: lstatSync(reads).ino, ana: ana.id, bo: bo.id };
}

describe("R6 R5-2b: a hard-linked read log is not appended to and not trimmed", () => {
  for (const where of ["store", "outside"] as const) {
    it(`second link in the ${where} dir: no new entry lands in the shared file`, async () => {
      const at = await linked(where);
      await at.store.get(at.bo);
      expect(readFileSync(at.other, "utf8"), "the file the other name holds is byte-identical after a read").toBe(at.held);
    });

    it(`second link in the ${where} dir: a run of reads past the ring size does not replace or empty the store's own copy`, async () => {
      const at = await linked(where);
      for (let index = 0; index < 10; index += 1) await at.store.get(at.bo);
      expect(readFileSync(at.reads, "utf8"), "the store's own copy of the read log keeps its entries").toBe(at.held);
      expect(lstatSync(at.reads).ino, "the store's own copy is not replaced by a trim rewrite").toBe(at.ino);
      expect(readFileSync(at.other, "utf8"), "the file the other name holds is byte-identical").toBe(at.held);
    });

    it(`second link in the ${where} dir: after a run of reads the erase receipt is not verified`, async () => {
      const at = await linked(where);
      for (let index = 0; index < 10; index += 1) await at.store.get(at.bo);
      const receipt = await verifiablyDeleteMemory(at.store, at.ana, FAST);
      expect(receipt.deleted, "the record is deleted").toBe(true);
      expect(receipt.verified, "a hard-linked read log is a residual: the receipt is not verified").toBe(false);
      expect((receipt as { physicalResidualReasons?: unknown }).physicalResidualReasons, "the residual reasons name the linked read log").toContain("read_log_outside_store");
      expect(receipt.physicalResidualReason, "the residual reason: a second name of the read log is first hardlinked_store_file (F-B2 precedence)").toBe("hardlinked_store_file");
    });
  }
});
