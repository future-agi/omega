/**
 * R6 P1-1, D1: Ana's tombstone sidecar name is a hard link to Bo's valid sidecar (clear stores), which parks bo1 and bo2. An erase or a redaction in
 * Ana's store (delete(bo1), verifiablyDeleteMemory(bo1)) publishes no entry it read through the shared inode into a file of Ana's store: afterwards
 * Ana's listTombstones lists no Bo id, restore(bo2) puts nothing of Bo's live in Ana's document, no file of Ana's store (outside a damaged name)
 * holds Bo's canary, Bo's sidecar is byte-identical, and the receipt is verified:false with physicalResidual:true.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { linkSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const BO1 = "Bo one ERASURE_CANARY_6301", BO2 = "Bo two ERASURE_CANARY_6302";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;
const open = (file: string) => new FileMemoryStore(file, CLEAR as never);
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

async function planted() {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-p1-1-hl-sidecar-")));
  dirs.push(top);
  const anaDir = path.join(top, "ana"), boDir = path.join(top, "bo");
  await mkdir(anaDir); await mkdir(boDir);
  const boFile = path.join(boDir, "memory.json"), bo = open(boFile);
  const bo1 = await bo.put({ ...base, content: BO1, tags: ["Bo"] });
  const bo2 = await bo.put({ ...base, content: BO2, tags: ["Bo"] });
  await bo.tombstone(bo1.id, { reason: "decay-eviction" });
  await bo.tombstone(bo2.id, { reason: "decay-eviction" });
  const boSidecar = `${boFile}.tombstones.json`;
  expect(readFileSync(boSidecar, "utf8"), "Bo's sidecar parks bo2").toContain("ERASURE_CANARY_6302");
  const anaFile = path.join(anaDir, "memory.json");
  const ana = await open(anaFile).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_6303", tags: ["Ana"] });
  const anaSidecar = `${anaFile}.tombstones.json`;
  linkSync(boSidecar, anaSidecar);
  expect(statSync(anaSidecar).nlink, "the hard link gives Bo's sidecar a second name").toBe(2);
  return { anaDir, anaFile, anaSidecar, boSidecar, boBytes: readFileSync(boSidecar), ana, bo1, bo2 };
}

type Planted = Awaited<ReturnType<typeof planted>>;

/** After the erase: nothing of Bo's is listed, restorable or held in a file of Ana's store outside a damaged name. */
async function expectNothingForeignPublished(at: Planted): Promise<void> {
  let listed: unknown[] = [];
  try { listed = await open(at.anaFile).listTombstones({ allTenants: true } as never); } catch { listed = []; }
  expect(JSON.stringify(listed), "Ana's listTombstones lists no Bo id").not.toContain(at.bo2.id);
  try { await open(at.anaFile).restore(at.bo2.id); } catch { /* a refusal publishes nothing */ }
  expect((await open(at.anaFile).list()).map((record) => record.id), "bo2 is not live in Ana's store").not.toContain(at.bo2.id);
  for (const name of readdirSync(at.anaDir)) {
    if (name.includes(".damaged-")) continue;
    const file = path.join(at.anaDir, name);
    if (!statSync(file).isFile()) continue;
    expect(readFileSync(file, "utf8"), `${name} in Ana's store holds no canary of Bo's`).not.toContain("ERASURE_CANARY_6302");
  }
  expect(readFileSync(at.boSidecar).equals(at.boBytes), "Bo's sidecar is byte-identical").toBe(true);
}

describe("R6 P1-1 D1: an erase over a sidecar name hard-linked to another store's sidecar publishes nothing it read through the link", () => {
  it("Ana's delete(bo1) publishes no Bo entry into Ana's store", async () => {
    const at = await planted();
    try { await open(at.anaFile).delete(at.bo1.id); } catch { /* a refusal publishes nothing */ }
    await expectNothingForeignPublished(at);
  });

  it("verifiablyDeleteMemory(bo1) in Ana's store is verified:false and publishes no Bo entry into Ana's store", async () => {
    const at = await planted();
    const receipt = await verifiablyDeleteMemory(open(at.anaFile), at.bo1.id, FAST);
    expect(receipt.verified, "the receipt over a hard-linked sidecar is not verified").toBe(false);
    expect(receipt.physicalResidual, "physicalResidual is true").toBe(true);
    await expectNothingForeignPublished(at);
  });

  it("verifiablyDeleteMemory of Ana's own live record is verified:false and publishes no Bo entry into Ana's store", async () => {
    const at = await planted();
    const receipt = await verifiablyDeleteMemory(open(at.anaFile), at.ana.id, FAST);
    expect(receipt.deleted, "the erase of Ana's record ran").toBe(true);
    expect(receipt.verified, "the receipt over a hard-linked sidecar is not verified").toBe(false);
    expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason, "the machine reason").toBe("hardlinked_store_file");
    await expectNothingForeignPublished(at);
  });
});
