/**
 * R6 durability line, finding R5-2: a read log that is a link (a symlink at the store's `reads.jsonl` name, or a name with
 * more than one hard link) is not scrubbed by an erase, so it is a residual. The receipt of `verifiablyDeleteMemory` says
 * verified: false with `read_log_outside_store`, the erased id stays pending in the read log, and `readAccessLog` does not
 * serve the erased id or its queryHash through the link (from the erasing store or from a store opened afterwards).
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_61";
const BO = "Bo keeps the spare key ERASURE_CANARY_62";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;

type Entry = { readonly ids: readonly string[]; readonly queryHash?: string };
type Store = FileMemoryStore & { readAccessLog(options?: Record<string, unknown>): Promise<Entry[]> };
const open = (file: string) => new FileMemoryStore(file, CLEAR as never) as Store;
const pendingOf = (store: Store): ReadonlySet<string> => (store as unknown as { readLog: { pendingErase: ReadonlySet<string> } }).readLog.pendingErase;

/** A store holding Ana and Bo whose read log names Ana (a get and a search) and Bo; returns Ana's id and the queryHash of the search that found her. */
async function seeded() {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-r5-2-")));
  dirs.push(top);
  const dir = path.join(top, "store"), outside = path.join(top, "outside");
  await mkdir(dir);
  await mkdir(outside);
  const file = path.join(dir, "memory.json"), reads = `${file}.reads.jsonl`;
  const store = open(file);
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
  await store.get(ana.id);
  await store.search({ text: "Ana waters the ferns", scopes: ["workspace"], workspaceId: "w", limit: 5 } as never);
  await store.get(bo.id);
  const held = readFileSync(reads, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Entry);
  const hash = held.find((entry) => entry.queryHash !== undefined && entry.ids.includes(ana.id))?.queryHash;
  expect(hash, "the seeded search entry names Ana with a queryHash").toBeTypeOf("string");
  return { dir, outside, file, reads, store, ana: ana.id, bo: bo.id, hash: hash! };
}

/** Whether `entries` name `id` or carry `hash`. */
const serves = (entries: readonly Entry[], id: string, hash: string): boolean => entries.some((entry) => entry.ids.includes(id) || entry.queryHash === hash);

type Seeded = Awaited<ReturnType<typeof seeded>>;
const cases: ReadonlyArray<readonly [string, (at: Seeded) => Promise<void>]> = [
  ["a symlink to a file in the store dir", async (at) => { const held = path.join(at.dir, "kept-reads.log"); await rename(at.reads, held); await symlink("kept-reads.log", at.reads); }],
  ["a symlink to a file in another dir", async (at) => { const held = path.join(at.outside, "kept-reads.log"); await rename(at.reads, held); await symlink(held, at.reads); }],
  ["a second hard link in the store dir", async (at) => { await link(at.reads, path.join(at.dir, "kept-reads.log")); }],
  ["a second hard link in another dir", async (at) => { await link(at.reads, path.join(at.outside, "kept-reads.log")); }]
];

describe("R6 R5-2: a read log that is a link is a residual of the erase", () => {
  for (const [name, plant] of cases) {
    it(`${name}: the receipt is not verified and names read_log_outside_store`, async () => {
      const at = await seeded();
      await plant(at);
      const receipt = await verifiablyDeleteMemory(at.store, at.ana, FAST);
      expect(receipt.deleted, "the record is deleted").toBe(true);
      expect(receipt.verified, "a linked read log is a residual: the receipt is not verified").toBe(false);
      expect(receipt.physicalResidual, "the receipt reports a physical residual").toBe(true);
      expect((receipt as { physicalResidualReasons?: unknown }).physicalResidualReasons, "the residual reasons name the linked read log").toContain("read_log_outside_store");
      expect(receipt.physicalResidualReason, "the residual reason: a second name of the read log is first hardlinked_store_file (F-B2 precedence)").toBe(name.includes("hard link") ? "hardlinked_store_file" : "read_log_outside_store");
    });

    it(`${name}: the erased id stays pending in the read log`, async () => {
      const at = await seeded();
      await plant(at);
      await verifiablyDeleteMemory(at.store, at.ana, FAST);
      expect(pendingOf(at.store).has(at.ana), "the erased id stays pending while the read log is a link").toBe(true);
    });

    it(`${name}: readAccessLog does not serve the erased id or its queryHash through the link`, async () => {
      const at = await seeded();
      await plant(at);
      await verifiablyDeleteMemory(at.store, at.ana, FAST);
      const entries = await at.store.readAccessLog({ allTenants: true });
      expect(serves(entries, at.ana, at.hash), "the erasing store's readAccessLog serves the erased id or its queryHash").toBe(false);
      const fresh = await open(at.file).readAccessLog({ allTenants: true });
      expect(serves(fresh, at.ana, at.hash), "a store opened afterwards serves the erased id or its queryHash through the link").toBe(false);
    });
  }
});
