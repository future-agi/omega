/**
 * R6 durability line, F-C (P3, fi-security I5): the identity pins of the erases in progress were queued per (path, id) and taken by ANY receipt
 * lookup of that id. Bo's tenant view probing Ana's id (its not-owned branch still asks the store for the store-wide residual) took Ana's pin, and
 * Ana's receipt then said verified over a document swapped during her erase. A pin belongs to the one `verifiablyDeleteMemory` call that made it:
 * a lookup from another call, or from no call, takes nothing, and the pin is dropped when its call ends, so plain deletes that no receipt follows
 * leave nothing behind.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { copyFileSync, renameSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { damagedSidecarResidual } from "./stores/memory-tombstones.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_85";
const BO = "Bo keeps the spare key ERASURE_CANARY_86";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r6-fc-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, { embedder: null, encryption: false } as never);
  const view = (orgId: string) => createTenantScopedMemoryStore(store as never, { orgId, workspaceId: "w" }, { tenancy: "multi-tenant" });
  return { dir, file, store, anaView: view("org-a"), boView: view("org-b") };
}

const reasonOf = (receipt: object): unknown => (receipt as { physicalResidualReason?: unknown }).physicalResidualReason;
const swapInOtherInode = (file: string): void => { copyFileSync(file, `${file}.swap`); renameSync(`${file}.swap`, file); };

/** Runs `step` once, after the first call of `target[method]` returns. */
function afterOnce(target: object, method: string, step: () => Promise<void>): void {
  const holder = target as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = holder[method]!;
  let fired = false;
  holder[method] = async function (...args: unknown[]): Promise<unknown> {
    const result = await original.apply(target, args);
    if (!fired) { fired = true; await step(); }
    return result;
  };
}

describe("R6 F-C: a receipt lookup takes only its own call's pin", () => {
  it("Bo's view probing Ana's id during Ana's erase leaves Ana's receipt unverified over a swapped document", async () => {
    const at = await fresh();
    const ana = await at.store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never);
    await at.store.put({ ...base, orgId: "org-b", content: BO, tags: ["Bo"] } as never);
    let probed = false;
    afterOnce(at.anaView, "redactMemoryOperations", async () => {
      swapInOtherInode(at.file); // after Ana's last locked step, before her receipt
      const probe = await verifiablyDeleteMemory(at.boView, ana.id, FAST);
      probed = probe.deleted === false;
    });
    const receipt = await verifiablyDeleteMemory(at.anaView, ana.id, FAST);
    expect(probed, "Bo's probe ran during Ana's erase and deleted nothing").toBe(true);
    expect(receipt.deleted, "Ana's erase removed her record").toBe(true);
    expect(receipt.verified, "Ana's receipt is unverified: her document was swapped during her erase").toBe(false);
    expect(reasonOf(receipt), "with the machine reason of the swap").toBe("document_identity_changed");
  });

  it("Bo's view probing Ana's id on the raw store's erase leaves Ana's receipt unverified too", async () => {
    const at = await fresh();
    const ana = await at.store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never);
    afterOnce(at.store, "redactMemoryOperations", async () => {
      swapInOtherInode(at.file);
      await verifiablyDeleteMemory(at.boView, ana.id, FAST);
    });
    const receipt = await verifiablyDeleteMemory(at.store, ana.id, FAST);
    expect(receipt.verified, "the raw store's receipt is unverified after Bo's probe").toBe(false);
    expect(reasonOf(receipt)).toBe("document_identity_changed");
  });

  it("a residual lookup made outside any erase call takes nothing from Ana's erase", async () => {
    const at = await fresh();
    const ana = await at.store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never);
    afterOnce(at.store, "redactMemoryOperations", async () => {
      swapInOtherInode(at.file);
      await damagedSidecarResidual(at.store, ana.id);
      await damagedSidecarResidual(at.store, ana.id);
    });
    const receipt = await verifiablyDeleteMemory(at.store, ana.id, FAST);
    expect(receipt.verified, "a lookup of no erase call leaves Ana's pin in place").toBe(false);
    expect(reasonOf(receipt)).toBe("document_identity_changed");
  });

  it("2000 plain deletes of a missing id leave no pin behind: they stay flat in time, and a later receipt sees only its own erase", async () => {
    const at = await fresh();
    await at.store.put({ ...base, content: ANA, tags: ["Ana"] });
    const ghost = "mem_r6_fc_ghost";
    const took: number[] = [];
    for (let index = 0; index < 2000; index += 1) {
      const started = performance.now();
      expect(await at.store.delete(ghost)).toBe(false);
      took.push(performance.now() - started);
    }
    const median = (values: number[]): number => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]!; };
    const first = median(took.slice(0, 500)), last = median(took.slice(-500));
    expect(last, `the median of the last 500 deletes (${last.toFixed(2)} ms) is not markedly above the first 500's (${first.toFixed(2)} ms)`).toBeLessThan(first * 8 + 50);
    // The same load for both: deletes on this store, interleaved with deletes on a store with no history, take about the same time.
    const baseline = (await fresh()).store;
    await baseline.put({ ...base, content: ANA, tags: ["Ana"] });
    const old: number[] = [], young: number[] = [];
    for (let index = 0; index < 200; index += 1) {
      for (const [store, into] of [[at.store, old], [baseline, young]] as const) {
        const started = performance.now();
        await store.delete(ghost);
        into.push(performance.now() - started);
      }
    }
    expect(median(old), `after 2000 deletes a delete (${median(old).toFixed(2)} ms) is not markedly slower than on a store with no history (${median(young).toFixed(2)} ms)`).toBeLessThan(median(young) * 3 + 5);
    // The document is replaced from outside, then a locked step of this store runs: a pin a delete left behind would note the swap.
    swapInOtherInode(at.file);
    await at.store.put({ ...base, content: BO, tags: ["Bo"] });
    const receipt = await verifiablyDeleteMemory(at.store, ghost, FAST);
    expect(reasonOf(receipt), "a receipt for an erase that saw no change carries no reason left by earlier deletes").toBeUndefined();
    expect(receipt.verified, "the receipt of an undisturbed erase of a missing id verifies").toBe(true);
  }, 300_000);
});
