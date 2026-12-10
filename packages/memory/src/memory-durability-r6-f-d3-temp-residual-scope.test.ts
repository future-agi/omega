/**
 * R6 durability line, F-D3 (P3, repair of F-D): `store_temp_present` named the wrong set of files. Another program's in-flight `<file>.<pid>.tmp`
 * in a shared `.omega/` directory kept every receipt unverified, while a memory writer's random temp whose target did not exist yet (the first
 * write of an event log, anchor or vector cache kept beside the document, killed mid-way) was not named, and the receipt said verified over its
 * bytes. The residual names the temps of the memory package's writers by their shapes: any temp named from the document, any random temp
 * `<file>.<16 hex>` (with or without its target), and the file lock's `<file>.<pid>.<n>.<8 hex>.tmp`.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

async function seeded() {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-fd3-")));
  dirs.push(dir);
  const store = new FileMemoryStore(path.join(dir, "memory.json"), CLEAR as never);
  const ana = await store.put({ ...base, content: "Ana waters the ferns" });
  await store.put({ ...base, content: "Bo mends the net" });
  return { dir, store, ana };
}

const outcome = (receipt: { verified: boolean; physicalResidualReason?: unknown }) => ({ verified: receipt.verified, reason: receipt.physicalResidualReason });

describe("R6 F-D3: store_temp_present names the memory writers' temps, not another program's", () => {
  it("another live program's `session.json.<pid>.tmp` in the directory leaves the receipt verified and the temp in place", async () => {
    const at = await seeded();
    await writeFile(path.join(at.dir, "session.json"), "{}\n");
    const temp = path.join(at.dir, `session.json.${process.ppid}.tmp`);
    await writeFile(temp, "{}\n");
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(outcome(receipt)).toEqual({ verified: true, reason: undefined });
    expect(existsSync(temp)).toBe(true);
  });

  it("a random temp of a first anchor write (no target yet) holding a canary keeps the receipt unverified with store_temp_present", async () => {
    const at = await seeded();
    await writeFile(path.join(at.dir, "events.jsonl"), "");
    await writeFile(path.join(at.dir, `events.jsonl.anchor.json.${randomBytes(8).toString("hex")}`), `{"head":"ERASURE_CANARY_111","id":"${at.ana.id}"}\n`, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(outcome(receipt)).toEqual({ verified: false, reason: "store_temp_present" });
  });

  it("a random temp of a first event-log write (no target, no log yet) keeps the receipt unverified with store_temp_present", async () => {
    const at = await seeded();
    await writeFile(path.join(at.dir, `events.jsonl.${randomBytes(8).toString("hex")}`), `{"id":"${at.ana.id}","text":"ERASURE_CANARY_112"}\n`, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(outcome(receipt)).toEqual({ verified: false, reason: "store_temp_present" });
  });

  it("a file-lock shaped temp `<queue>.<live pid>.<n>.<8 hex>.tmp` of another process, with no target yet, keeps the receipt unverified", async () => {
    const at = await seeded();
    await writeFile(path.join(at.dir, `promotion-queue.json.${process.ppid}.3.${randomBytes(4).toString("hex")}.tmp`), `{"id":"${at.ana.id}"}\n`, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id, FAST);
    expect(outcome(receipt)).toEqual({ verified: false, reason: "store_temp_present" });
  });
});
