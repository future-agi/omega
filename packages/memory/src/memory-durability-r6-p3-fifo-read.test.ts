/**
 * R6 durability line, P3: a FIFO at the read log name, or at a name a no-follow store read opens, does not hold the call (the open is
 * non-blocking and the descriptor must be a regular file): a read, an append, `readAccessLog` and an erase settle, and the erase is not
 * verified. A refusal raised by a READ is worded as a read refusal, not as a write refusal. Each case gives the call a short budget; a
 * call that is still pending is released by opening the FIFO from the test (read and write), so no open stays blocked after the test.
 * Synthetic fixtures (Ana); canaries ERASURE_CANARY_<n>; no network. Skipped where `mkfifo` is not available.
 */
import { execFileSync } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, rmSync } from "node:fs";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { readStoreFileNoFollow } from "./store-file-read.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_69";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;
const BUDGET_MS = 1500;

function mkfifo(file: string): boolean {
  try { execFileSync("mkfifo", ["-m", "600", file], { stdio: "ignore" }); return true; } catch { return false; }
}
const HAS_FIFO = process.platform !== "win32" && (() => {
  const probe = mkdtempSync(path.join(tmpdir(), "omega-r6-fifo-probe-"));
  try { return mkfifo(path.join(probe, "p")); } finally { rmSync(probe, { recursive: true, force: true }); }
})();

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Whether `run` settles within the budget. A call still pending is then released: the FIFO is opened read-write (a blocked open pairs with it) and closed (a blocked read sees its end), a few times. */
async function settlesWithin(run: Promise<unknown>, fifo: string): Promise<boolean> {
  let done = false;
  const tracked = run.then(() => { done = true; }, () => { done = true; });
  await Promise.race([tracked, pause(BUDGET_MS)]);
  const settled = done;
  for (let round = 0; !done && round < 20; round += 1) {
    const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    await pause(100);
    closeSync(fd);
    await Promise.race([tracked, pause(100)]);
  }
  return settled;
}

async function storeWithFifoReadLog() {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-fifo-")));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"), reads = `${file}.reads.jsonl`;
  const store = new FileMemoryStore(file, CLEAR as never) as FileMemoryStore & { readAccessLog(options?: Record<string, unknown>): Promise<unknown[]> };
  const ana = await store.put({ ...base, content: ANA });
  await rm(reads, { force: true });
  expect(mkfifo(reads), "a FIFO is made at the read log name").toBe(true);
  return { store, reads, ana: ana.id };
}

describe.skipIf(!HAS_FIFO)("R6 P3: a FIFO at the read log name does not hold a call", () => {
  it("a get (which appends to the read log) settles", async () => {
    const at = await storeWithFifoReadLog();
    expect(await settlesWithin(at.store.get(at.ana), at.reads), "a get settles within the budget").toBe(true);
  });

  it("readAccessLog settles and serves nothing", async () => {
    const at = await storeWithFifoReadLog();
    let served: unknown[] | undefined;
    expect(await settlesWithin(at.store.readAccessLog({ allTenants: true }).then((entries) => { served = entries; }), at.reads), "readAccessLog settles within the budget").toBe(true);
    expect(served, "readAccessLog serves nothing from a FIFO").toEqual([]);
  });

  it("an erase settles and its receipt is not verified", async () => {
    const at = await storeWithFifoReadLog();
    let verified: boolean | undefined;
    expect(await settlesWithin(verifiablyDeleteMemory(at.store, at.ana, FAST).then((receipt) => { verified = receipt.verified; }), at.reads), "the erase settles within the budget").toBe(true);
    expect(verified, "a read log that is not a regular file is a residual: the receipt is not verified").toBe(false);
  });
});

describe("R6 P3: a no-follow store read", () => {
  async function dir() {
    const made = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-nofollow-read-")));
    dirs.push(made);
    return made;
  }

  it.skipIf(!HAS_FIFO)("of a FIFO settles and is refused as a file that is not a regular file", async () => {
    const fifo = path.join(await dir(), "memory.json");
    expect(mkfifo(fifo)).toBe(true);
    let failure: unknown;
    expect(await settlesWithin(readStoreFileNoFollow(fifo).catch((error: unknown) => { failure = error; }), fifo), "the read settles within the budget").toBe(true);
    expect(failure, "the read is refused").toMatchObject({ code: "MEM_STORE_FILE_REFUSED", reason: "target_is_not_a_file" });
  });

  it("of a symlink is refused with a read wording, not a write wording", async () => {
    const at = await dir();
    await writeFile(path.join(at, "real.json"), "{}\n", { mode: 0o600 });
    await symlink("real.json", path.join(at, "memory.json"));
    const failure = await readStoreFileNoFollow(path.join(at, "memory.json")).then(() => undefined, (error: unknown) => error as Error);
    expect(failure, "the read is refused").toMatchObject({ code: "MEM_STORE_FILE_REFUSED", reason: "target_is_symlink" });
    expect(failure?.message, "a refused read does not say a write was refused").not.toMatch(/write|written/i);
    expect(failure?.message, "a refused read says a read was refused").toMatch(/read/i);
    expect(failure?.message, "the refusal names no file").not.toContain(at);
  });
});
