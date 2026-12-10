/**
 * R6 durability line, F-D (P2, fi-security I1): a stray temp of a store writer (a read-log rewrite, a keyfile write, an event-log or cache writer named
 * from another file) left in the store directory holds erased ids, callers and org ids. The receipt of `verifiablyDeleteMemory` does not say verified
 * while such bytes remain in the directory: the erase's locked steps sweep a temp no live writer holds (without waiting for the stale window), and a temp
 * another live process holds keeps the receipt `verified: false` with the value-free reason `store_temp_present`.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, existsSync, lstatSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns";
const BO = "Bo mends the net";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;

async function seeded() {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-fd-planted-")));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, CLEAR as never);
  const ana = await store.put({ ...base, content: ANA });
  await store.put({ ...base, content: BO });
  await store.get(ana.id);
  return { dir, file, store, ana };
}

/** A read-log line naming the erased id with a canary caller and org, as a killed rewrite leaves it. */
function readLogLine(id: string, canary: string): string {
  return `${JSON.stringify({ at: new Date().toISOString(), caller: canary, kind: "get", orgId: `${canary}_ORG`, ids: [id] })}\n`;
}

/** The names of the files in `dir` whose bytes hold `canary`. */
function filesHolding(dir: string, canary: string): string[] {
  return readdirSync(dir).filter((name) => lstatSync(path.join(dir, name)).isFile() && readFileSync(path.join(dir, name)).includes(canary)).sort();
}

describe("R6 F-D: a stray store temp holding the erased id", () => {
  it("a fresh <doc>.reads.jsonl.<16 hex> holding the erased id: the receipt is not verified while the canary bytes remain in the store directory", async () => {
    const at = await seeded();
    const canary = "ERASURE_CANARY_91";
    const temp = `${at.file}.reads.jsonl.${randomBytes(8).toString("hex")}`;
    await writeFile(temp, readLogLine(at.ana.id, canary), { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id);
    const remains = filesHolding(at.dir, canary);
    if (receipt.verified) expect(remains, "a verified receipt while the killed rewrite's bytes are in the store directory").toEqual([]);
    else expect({ physicalResidual: receipt.physicalResidual, reason: receipt.physicalResidualReason }).toEqual({ physicalResidual: true, reason: "store_temp_present" });
  });

  it("a fresh random temp of a writer named from another file in the store directory (an event log rewrite) does not leave a verified receipt over its bytes", async () => {
    const at = await seeded();
    const canary = "ERASURE_CANARY_92";
    await writeFile(path.join(at.dir, "events.jsonl"), "", { mode: 0o600 }); // the log the killed rewrite was replacing, kept beside the document
    await writeFile(path.join(at.dir, `events.jsonl.${randomBytes(8).toString("hex")}`), readLogLine(at.ana.id, canary), { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id);
    const remains = filesHolding(at.dir, canary);
    expect(remains.length > 0 && receipt.verified, "verified:true while the stray temp's bytes are in the store directory").toBe(false);
    if (!receipt.verified) expect(receipt.physicalResidualReason).toBe("store_temp_present");
  });

  it("a keyfile temp named with another live process's pid stays, and the receipt is verified:false with store_temp_present, value-free", async () => {
    const at = await seeded();
    const canary = "ERASURE_CANARY_93";
    const live = process.ppid; // the test runner's parent: alive, and not this process
    const temp = `${at.file}.key.${live}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, readLogLine(at.ana.id, canary), { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id);
    expect(existsSync(temp), "a live writer's temp is not swept by this process").toBe(true);
    expect({ verified: receipt.verified, physicalResidual: receipt.physicalResidual, reason: receipt.physicalResidualReason }).toEqual({ verified: false, physicalResidual: true, reason: "store_temp_present" });
    const json = JSON.stringify(memoryDeletionReceiptToJson(receipt));
    expect(json, "the receipt names no temp").not.toContain(path.basename(temp));
    expect(json, "the receipt holds no canary").not.toContain(canary);
    expect(json, "the receipt names no directory").not.toContain(at.dir);
  });

  it("a document temp of this process that no writer holds is swept by the erase without waiting for the stale window", async () => {
    const at = await seeded();
    const canary = "ERASURE_CANARY_94";
    const temp = `${at.file}.${process.pid}.999999.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temp, readLogLine(at.ana.id, canary), { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(at.store, at.ana.id);
    const remains = filesHolding(at.dir, canary);
    expect(remains.length > 0 && receipt.verified, "verified:true while the stray temp's bytes are in the store directory").toBe(false);
    expect(existsSync(temp), "the stray temp of this process, held by no writer, is swept").toBe(false);
    expect(receipt.verified, "the erase verifies once the temp is gone").toBe(true);
  });
});
