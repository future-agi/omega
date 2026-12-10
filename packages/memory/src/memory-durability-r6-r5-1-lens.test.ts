/**
 * R6 durability line, finding R5-1 (graded P1-1 by an independent lens), the lens repro. Two clear (unsealed) stores in sibling dirs: Bo's store
 * (`bo/`) parks b2, which holds a canary, so Bo's sidecar is a valid JSON sidecar that lists b2; Ana's store (`ana/`) holds a1 live, and Ana's
 * sidecar name is a link to Bo's sidecar (a symlink, or a hard link: nlink 2). Ana's listTombstones lists none of Bo's id, org or workspace;
 * Ana's restore(b2) publishes nothing (Ana's document byte-identical, the canary absent from it); the erase receipt of a1 is verified:false.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { linkSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const CANARY = "ERASURE_CANARY_621";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;
const open = (file: string) => new FileMemoryStore(file, CLEAR as never);
const record = (orgId: string, workspaceId: string, content: string, tag: string) =>
  ({ scope: "workspace" as const, orgId, workspaceId, kind: "semantic" as const, importance: 0.5, tags: [tag], metadata: { omegaRetentionClass: "operational" }, content }) as never;

async function lens(kind: "symlink" | "hardlink") {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-r5-1-lens-")));
  dirs.push(top);
  const anaDir = path.join(top, "ana"), boDir = path.join(top, "bo");
  await mkdir(anaDir);
  await mkdir(boDir);
  const boFile = path.join(boDir, "memory.json");
  const bo = open(boFile);
  const b2 = await bo.put(record("org-bo", "ws-bo", `Bo keeps the spare key ${CANARY}`, "Bo"));
  await bo.tombstone(b2.id, { reason: "decay-eviction" });
  const boSidecar = `${boFile}.tombstones.json`;
  const parsed = JSON.parse(readFileSync(boSidecar, "utf8")) as { tombstones: { record: { id: string } }[] };
  expect(parsed.tombstones.map((entry) => entry.record.id), "Bo's sidecar is a valid JSON sidecar listing b2").toEqual([b2.id]);
  const anaFile = path.join(anaDir, "memory.json");
  const a1 = await open(anaFile).put(record("org-ana", "ws-ana", "Ana waters the ferns ERASURE_CANARY_622", "Ana"));
  const anaSidecar = `${anaFile}.tombstones.json`;
  if (kind === "symlink") await symlink(boSidecar, anaSidecar);
  else { linkSync(boSidecar, anaSidecar); expect(statSync(anaSidecar).nlink, "the hard link gives the file two names").toBe(2); }
  return { anaFile, boSidecar, boBytes: readFileSync(boSidecar), a1, b2 };
}

for (const kind of ["symlink", "hardlink"] as const) {
  describe(`R5-1 lens repro, clear stores: Ana's sidecar name is a ${kind} to Bo's sidecar`, () => {
    it("Ana's listTombstones lists none of Bo's id, org or workspace", async () => {
      const at = await lens(kind);
      let listed: unknown[] = [];
      try { listed = await open(at.anaFile).listTombstones({ allTenants: true } as never); } catch { listed = []; }
      const text = JSON.stringify(listed);
      for (const foreign of [at.b2.id, "org-bo", "ws-bo", CANARY]) expect(text, `Ana's listTombstones holds no ${foreign === at.b2.id ? "b2 id" : foreign}`).not.toContain(foreign);
    });

    it("Ana's restore(b2) publishes nothing: Ana's document is byte-identical and holds no canary", async () => {
      const at = await lens(kind);
      const before = readFileSync(at.anaFile);
      let restored: unknown;
      try { restored = await open(at.anaFile).restore(at.b2.id); } catch { restored = undefined; }
      expect(restored, "restore(b2) restores nothing in Ana's store").toBeUndefined();
      expect(readFileSync(at.anaFile).equals(before), "Ana's document is byte-identical after restore(b2)").toBe(true);
      expect(readFileSync(at.anaFile, "utf8"), "Ana's document holds no canary of Bo's").not.toContain(CANARY);
      expect(readFileSync(at.boSidecar).equals(at.boBytes), "Bo's sidecar is byte-identical").toBe(true);
    });

    it("the erase receipt of a1 in Ana's store is verified:false with physicalResidual:true", async () => {
      const at = await lens(kind);
      const receipt = await verifiablyDeleteMemory(open(at.anaFile), at.a1.id, FAST);
      expect(receipt.deleted, "the erase of a1 ran").toBe(true);
      expect(receipt.verified, `the receipt over a ${kind} at Ana's sidecar name is not verified`).toBe(false);
      expect(receipt.physicalResidual, "physicalResidual is true").toBe(true);
      expect(readFileSync(at.boSidecar).equals(at.boBytes), "Bo's sidecar is byte-identical").toBe(true);
    });
  });
}
