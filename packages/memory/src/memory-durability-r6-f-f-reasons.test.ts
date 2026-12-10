/**
 * R6 durability line, F-F: a store with several residual causes at once gives a receipt that lists every cause. `physicalResidualReasons` carries each
 * value-free machine reason once, in the precedence order of `physicalResidualReason`, which stays the first of the list. A store with one cause lists
 * that one; a store with none verifies and carries neither field. The receipt and its JSON hold no path, id, text or count.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { linkSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_601";
const BO = "Bo keeps the spare key ERASURE_CANARY_602";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const PLANTED = "0123456789abcdef";

async function fresh() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-r6-ff-"));
  dirs.push(root);
  const dir = path.join(root, "store");
  const outside = path.join(root, "outside");
  await mkdir(dir);
  await mkdir(outside);
  const file = path.join(dir, "memory.json");
  const sidecar = `${file}.tombstones.json`;
  return {
    dir, outside, file,
    open: () => new FileMemoryStore(file, { embedder: null, encryption: false } as never),
    plantDamaged: () => writeFile(`${sidecar}.damaged-${PLANTED}`, `{"tombstones": [{"record": {"content": "${BO}"`, { mode: 0o600 }),
    hardlink: () => { linkSync(file, path.join(outside, "backup.json")); expect(statSync(file).nlink, "the document has a second name").toBe(2); }
  };
}

type Receipt = Awaited<ReturnType<typeof verifiablyDeleteMemory>>;
const fieldsOf = (receipt: object): { reason?: unknown; reasons?: unknown } => ({
  reason: (receipt as { physicalResidualReason?: unknown }).physicalResidualReason,
  reasons: (receipt as { physicalResidualReasons?: unknown }).physicalResidualReasons
});

/** The receipt is unverified over a residual, lists `reasons` in order (in the object and in its JSON), and holds no path, text or planted name. */
function expectReasons(receipt: Receipt, reasons: string[], hidden: string[]): void {
  expect(receipt.verified, "the receipt must not say verified over a residual").toBe(false);
  expect(receipt.physicalResidual, "physicalResidual must be true").toBe(true);
  expect(fieldsOf(receipt).reasons, "physicalResidualReasons lists every cause, in precedence order").toEqual(reasons);
  expect(fieldsOf(receipt).reason, "physicalResidualReason stays the first (precedence) reason").toBe(reasons[0]);
  const json = memoryDeletionReceiptToJson(receipt);
  expect(fieldsOf(json).reasons, "the JSON projection carries the list").toEqual(reasons);
  expect(fieldsOf(json).reason, "the JSON projection keeps the first reason").toBe(reasons[0]);
  const text = JSON.stringify(json) + JSON.stringify(receipt);
  for (const secret of [...hidden, "ERASURE_CANARY", "damaged-", PLANTED, "tombstones.json", tmpdir()]) expect(text, `the receipt JSON must not hold ${secret}`).not.toContain(secret);
}

describe("R6 F-F: the receipt lists every residual cause", () => {
  it("a damaged sidecar entry and a hardlinked document at once give both reasons, hardlinked_store_file first", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    at.hardlink();
    await at.plantDamaged();
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expectReasons(receipt, ["hardlinked_store_file", "damaged_sidecar_present"], [at.dir, at.outside]);
    expect(receipt.deleted, "the erase still removed Ana").toBe(true);
  });

  it("a tenant view's receipt lists both reasons too, with no path or tenant", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never);
    at.hardlink();
    await at.plantDamaged();
    const view = createTenantScopedMemoryStore(store as never, { orgId: "org-a", workspaceId: "w" }, { tenancy: "multi-tenant" });
    const receipt = await verifiablyDeleteMemory(view, ana.id, FAST);
    expectReasons(receipt, ["hardlinked_store_file", "damaged_sidecar_present"], [at.dir, at.outside, "org-a"]);
  });

  it("one cause gives a list of one reason", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await at.plantDamaged();
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expectReasons(receipt, ["damaged_sidecar_present"], [at.dir]);
  });

  it("no cause: the receipt verifies and carries neither reason field", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.verified, "a store with no residual verifies").toBe(true);
    expect(Object.keys(receipt), "no reason field on a verified receipt").not.toContain("physicalResidualReason");
    expect(Object.keys(receipt), "no reason list on a verified receipt").not.toContain("physicalResidualReasons");
    expect(Object.keys(memoryDeletionReceiptToJson(receipt)), "no reason list in the JSON of a verified receipt").not.toContain("physicalResidualReasons");
  });
});
