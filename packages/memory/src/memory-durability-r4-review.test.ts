/**
 * R4 review follow-ups: an id the store does not hold on a fresh store verifies (no document at the start of the erase is not an identity change),
 * a torn event log reached through a symlink is not truncated through the link, a directory that cannot be listed does not verify, and two erases of one id
 * each keep their own pin. Synthetic fixtures; canaries ERASURE_CANARY_<n>.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createMemoryEventLog } from "./event-log/index.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) { try { chmodSync(dir, 0o700); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); } });
const tmp = (): string => { const dir = mkdtempSync(path.join(tmpdir(), "omega-r4-review-")); dirs.push(dir); return dir; };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

describe("R4 review follow-ups", () => {
  it("an id the store does not hold, on a store with no document yet, verifies", async () => {
    const store = new FileMemoryStore(path.join(tmp(), "memory.json"), { embedder: null, encryption: false } as never);
    const receipt = await verifiablyDeleteMemory(store, "mem_not_held", FAST);
    expect(receipt.physicalResidual).toBe(false);
    expect(receipt.verified).toBe(true);
  });

  it("two erases of one id on one store each verify (each keeps its own pin)", async () => {
    const store = new FileMemoryStore(path.join(tmp(), "memory.json"), { embedder: null, encryption: false } as never);
    const ana = await store.put({ scope: "workspace", workspaceId: "w", kind: "semantic", content: "Ana waters the ferns ERASURE_CANARY_61", tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } });
    const [first, second] = await Promise.all([verifiablyDeleteMemory(store, ana.id, FAST), verifiablyDeleteMemory(store, ana.id, FAST)]);
    expect([first.verified, second.verified]).toEqual([true, true]);
  });

  it("a torn event log reached through a symlink is not truncated through the link", () => {
    const top = tmp(), store = path.join(top, "store"), outside = path.join(top, "outside");
    mkdirSync(store); mkdirSync(outside);
    const victim = path.join(outside, "victim.jsonl");
    const text = "ERASURE_CANARY_62 line one\nERASURE_CANARY_63 torn tail without newline";
    writeFileSync(victim, text);
    symlinkSync(victim, path.join(store, "log.jsonl"));
    try { createMemoryEventLog({ filePath: path.join(store, "log.jsonl") }); } catch { /* a refusal is the safe outcome */ }
    expect(readFileSync(victim, "utf8"), "the file behind the link is byte-identical").toBe(text);
  });

  it("a store directory the process cannot list does not verify", async () => {
    if (process.getuid?.() === 0) return; // root lists any directory
    const dir = tmp();
    const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, encryption: false } as never);
    const ana = await store.put({ scope: "workspace", workspaceId: "w", kind: "semantic", content: "Ana ERASURE_CANARY_64", tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } });
    await store.delete(ana.id);
    chmodSync(dir, 0o300);
    try {
      const receipt = await verifiablyDeleteMemory(store, ana.id, FAST).catch(() => undefined);
      if (receipt !== undefined) expect(receipt.verified).toBe(false);
    } finally { chmodSync(dir, 0o700); }
  });
});
