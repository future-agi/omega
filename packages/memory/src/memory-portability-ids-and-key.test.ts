/**
 * Two gaps in portable memory: imported supersession pointers kept the SOURCE store's ids, and the seal
 * was unkeyed, so an edited bundle that was re-sealed verified.
 */
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { createBitemporalEnvelope, readBitemporalEnvelope } from "./temporal/index.js";
import { exportPortableMemoryBundle, exportPortableMemoryBundleFromStore, verifyPortableMemoryBundle } from "./memory-portability.js";
import type { PortableMemoryBundle } from "./memory-portability.js";
import { importPortableMemoryBundle } from "./memory-portability-transfer.js";

const NOW = () => "2026-07-28T00:00:00.000Z";

async function supersededChain(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  const old = await store.put({ scope: "org", orgId: "acme", content: "the payment limit is 100k", tags: [], importance: 0.8 });
  const fresh = await store.put({ scope: "org", orgId: "acme", content: "the payment limit is 500k", tags: [], importance: 0.8 });
  await store.applyTemporalEnvelope(
    old.id,
    createBitemporalEnvelope({
      validFrom: "2026-01-01T00:00:00.000Z",
      validTo: "2026-07-01T00:00:00.000Z",
      recordedAt: "2026-01-01T00:00:00.000Z",
      invalidatedAt: "2026-07-01T00:00:00.000Z",
      supersededBy: fresh.id,
      coverage: "asserted"
    })
  );
  await store.applyTemporalEnvelope(
    fresh.id,
    createBitemporalEnvelope({
      validFrom: "2026-07-01T00:00:00.000Z",
      recordedAt: "2026-07-01T00:00:00.000Z",
      supersedes: old.id,
      coverage: "asserted"
    })
  );
  return store;
}

describe("importing rewrites supersession pointers to the new ids", () => {
  it("walks supersededBy / supersedes to records that exist in the target store", async () => {
    const source = await supersededChain();
    const bundle = await exportPortableMemoryBundleFromStore(source, { exporterId: "src", now: NOW });
    const target = new InMemoryMemoryStore();
    const result = await importPortableMemoryBundle(bundle, target);
    expect(result.refused).toBe(false);
    expect(result.imported).toBe(2);

    const records = await target.list();
    const byContent = new Map(records.map((record) => [record.content, record]));
    const oldRecord = byContent.get("the payment limit is 100k")!;
    const newRecord = byContent.get("the payment limit is 500k")!;
    expect(readBitemporalEnvelope(oldRecord.metadata)?.supersededBy).toBe(newRecord.id);
    expect(readBitemporalEnvelope(newRecord.metadata)?.supersedes).toBe(oldRecord.id);

    // The id map is returned so callers can remap their own references.
    const sourceIds = (await source.list()).map((record) => record.id).sort();
    expect(Object.keys(result.idMap ?? {}).sort()).toEqual(sourceIds);
    expect(new Set(Object.values(result.idMap ?? {}))).toEqual(new Set([oldRecord.id, newRecord.id]));
  });
});

describe("keyed seal", () => {
  const KEY = "export-signing-key-held-by-the-customer";

  async function keyedBundle(): Promise<PortableMemoryBundle> {
    const source = await supersededChain();
    return exportPortableMemoryBundleFromStore(source, { exporterId: "src", now: NOW, sealKey: KEY });
  }

  it.each([null, false, 42, "seal", [], {}, { algorithm: "hmac-sha256", mac: null },
    { algorithm: "hmac-sha256", mac: "00" }, { algorithm: "other", mac: "f".repeat(64) }])(
    "refuses malformed keyed seals without throwing (%j)", async (keyed) => {
      const bundle = await keyedBundle();
      const malformed = { ...bundle, seal: { ...bundle.seal, keyed } };
      const verification = verifyPortableMemoryBundle(malformed, { sealKey: KEY });
      expect(verification.ok).toBe(false);
      expect(verification.violations.length).toBeGreaterThan(0);
      const target = new InMemoryMemoryStore();
      expect(await importPortableMemoryBundle(malformed, target, { sealKey: KEY })).toMatchObject({ refused: true, imported: 0 });
      expect(await target.list()).toEqual([]);
    }
  );

  /** What a carrier without the key can do: edit a record and recompute every unkeyed hash. */
  function editAndReseal(bundle: PortableMemoryBundle): PortableMemoryBundle {
    const records = bundle.entries.map((entry, index) =>
      index === 0 ? { ...entry.record, content: "the payment limit is unlimited" } : entry.record
    );
    const resealed = exportPortableMemoryBundle(records, {
      exporterId: bundle.manifest.exporterId,
      operations: bundle.operations,
      now: () => bundle.manifest.exportedAt
    });
    return { ...resealed, seal: { ...resealed.seal, ...(bundle.seal.keyed !== undefined ? { keyed: bundle.seal.keyed } : {}) } };
  }

  it("a keyed bundle verifies with the key, and an unkeyed verify still passes", async () => {
    const bundle = await keyedBundle();
    expect(bundle.seal.keyed?.algorithm).toBe("hmac-sha256");
    expect(verifyPortableMemoryBundle(bundle, { sealKey: KEY }).ok).toBe(true);
    expect(verifyPortableMemoryBundle(bundle).ok).toBe(true);
  });

  it("an edited, re-sealed bundle passes the unkeyed check but fails the keyed one", async () => {
    const forged = editAndReseal(await keyedBundle());
    expect(verifyPortableMemoryBundle(forged).ok).toBe(true);
    const keyed = verifyPortableMemoryBundle(forged, { sealKey: KEY });
    expect(keyed.ok).toBe(false);
    expect(keyed.violations.map((violation) => violation.code)).toContain("seal_key_mismatch");
  });

  it("the wrong key, or a bundle with no keyed seal, fails a keyed verify", async () => {
    const bundle = await keyedBundle();
    expect(verifyPortableMemoryBundle(bundle, { sealKey: "another key" }).ok).toBe(false);
    const unkeyed = exportPortableMemoryBundle(bundle.entries.map((entry) => entry.record), { exporterId: "src", now: NOW });
    const result = verifyPortableMemoryBundle(unkeyed, { sealKey: KEY });
    expect(result.violations.map((violation) => violation.code)).toEqual(["seal_unkeyed"]);
  });

  it("import with the key refuses a forged bundle", async () => {
    const forged = editAndReseal(await keyedBundle());
    const result = await importPortableMemoryBundle(forged, new InMemoryMemoryStore(), { sealKey: KEY });
    expect(result.refused).toBe(true);
    expect(result.imported).toBe(0);
  });
});
