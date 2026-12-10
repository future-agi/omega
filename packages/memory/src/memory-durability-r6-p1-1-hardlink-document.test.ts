/**
 * R6 P1-1, D2: Ana's document name is a hard link to Bo's valid document (clear, or sealed with Bo's default keyfile hard-linked beside it). Ana's
 * store serves none of Bo's records (list, get), publishes none of them into a file of Ana's store (put, erase), and the erase receipt is
 * verified:false with physicalResidual:true and the machine reason hardlinked_store_file. A default keyfile with a second hard link is refused
 * (value-free StoreFileRefusedError, target_is_hardlinked, a read wording).
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { linkSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";
import { StoreFileRefusedError } from "./store-file-write.js";
import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const BO1 = "Bo one ERASURE_CANARY_6311", BO2 = "Bo two ERASURE_CANARY_6312";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
type Posture = "clear" | "sealed";
const openAs = (posture: Posture) => (file: string) => new FileMemoryStore(file, { embedder: null, selector: null, ...(posture === "clear" ? { encryption: false } : {}) } as never);

async function settle<T>(run: () => Promise<T>): Promise<T | undefined> {
  try { return await run(); } catch { return undefined; }
}

async function planted(posture: Posture) {
  const open = openAs(posture);
  const top = await realpath(await mkdtemp(path.join(tmpdir(), `omega-r6-p1-1-hl-doc-${posture}-`)));
  dirs.push(top);
  const anaDir = path.join(top, "ana"), boDir = path.join(top, "bo");
  await mkdir(anaDir); await mkdir(boDir);
  const boFile = path.join(boDir, "memory.json"), bo = open(boFile);
  const bo1 = await bo.put({ ...base, content: BO1, tags: ["Bo"] });
  const bo2 = await bo.put({ ...base, content: BO2, tags: ["Bo"] });
  const anaFile = path.join(anaDir, "memory.json");
  await open(anaFile).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_6313", tags: ["Ana"] });
  unlinkSync(anaFile);
  linkSync(boFile, anaFile);
  if (posture === "sealed") { unlinkSync(`${anaFile}.key`); linkSync(`${boFile}.key`, `${anaFile}.key`); }
  expect(statSync(anaFile).nlink, "the hard link gives Bo's document a second name").toBe(2);
  return { open, top, anaFile, boFile, boBytes: readFileSync(boFile), bo1, bo2 };
}

type Planted = Awaited<ReturnType<typeof planted>>;

/** Ana's document name holds no Bo record in a file of its own (it is still the shared inode, untouched, or a file without Bo's canary); Bo's document is byte-identical. */
async function expectNothingForeignPublished(at: Planted): Promise<void> {
  const shared = statSync(at.anaFile).ino === statSync(at.boFile).ino;
  if (!shared) expect(readFileSync(at.anaFile, "utf8"), "Ana's own document holds no Bo record").not.toContain("ERASURE_CANARY_631");
  expect(readFileSync(at.boFile).equals(at.boBytes), "Bo's document is byte-identical").toBe(true);
  const listed = (await settle(() => at.open(at.anaFile).list())) ?? [];
  expect(listed.map((record) => record.id), "Ana's list serves no Bo record").not.toContain(at.bo2.id);
}

for (const posture of ["clear", "sealed"] as const) {
  describe(`R6 P1-1 D2, ${posture}: Ana's document name is a hard link to Bo's document`, () => {
    it("Ana's list and get serve none of Bo's records", async () => {
      const at = await planted(posture);
      const listed = (await settle(() => at.open(at.anaFile).list())) ?? [];
      expect(listed.map((record) => record.id), "Ana's list serves no Bo record").not.toContain(at.bo1.id);
      const got = await settle(() => at.open(at.anaFile).get(at.bo1.id));
      expect(got, "Ana's get(bo1) serves nothing").toBeUndefined();
    });

    it("Ana's put publishes none of Bo's records into Ana's document", async () => {
      const at = await planted(posture);
      await settle(() => at.open(at.anaFile).put({ ...base, content: "Ana again", tags: ["Ana"] }));
      await expectNothingForeignPublished(at);
    });

    it("the erase receipt of bo1 in Ana's store is verified:false with hardlinked_store_file, and publishes nothing of Bo's", async () => {
      const at = await planted(posture);
      const receipt = await verifiablyDeleteMemory(at.open(at.anaFile), at.bo1.id, FAST);
      expect(receipt.verified, "the receipt over a hard-linked document is not verified").toBe(false);
      expect(receipt.physicalResidual, "physicalResidual is true").toBe(true);
      expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason, "the machine reason").toBe("hardlinked_store_file");
      const json = JSON.stringify(memoryDeletionReceiptToJson(receipt)) + JSON.stringify(receipt);
      for (const secret of [at.top, "ERASURE_CANARY"]) expect(json, `the receipt JSON holds no ${secret}`).not.toContain(secret);
      await expectNothingForeignPublished(at);
    });
  });
}

describe("R6 P1-1 D2: a default keyfile with a second hard link is refused", () => {
  it("a sealed store whose default keyfile has another name refuses the read, value-free", async () => {
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-p1-1-hl-key-")));
    dirs.push(top);
    const file = path.join(top, "memory.json"), open = openAs("sealed");
    await open(file).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_6314", tags: ["Ana"] });
    linkSync(`${file}.key`, path.join(top, "key-copy"));
    const failure = await open(file).list().then(() => undefined, (error: unknown) => error);
    expect(failure, "the read of a hard-linked keyfile is refused").toBeInstanceOf(StoreFileRefusedError);
    expect((failure as StoreFileRefusedError).reason).toBe("target_is_hardlinked");
    expect((failure as StoreFileRefusedError).operation).toBe("read");
    expect(String((failure as Error).message), "the refusal names no path").not.toContain(top);
  });
});
