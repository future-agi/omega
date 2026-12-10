import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore, InMemoryMemoryStore, type MemoryOperation, type MemoryStore } from "./stores/memory.js";
import { createProvenanceStampingMemoryStore } from "./memory-provenance.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  exportPortableMemoryBundle,
  exportPortableMemoryBundleFromStore,
  formatPortableMemoryVerification,
  OMEGA_PORTABLE_MEMORY_PROTOCOL,
  portableMemorySealToJson,
  verifyPortableMemoryBundle,
  type PortableMemoryBundle
} from "./memory-portability.js";
import {
  captureMemoryRecallProbes,
  importPortableMemoryBundle,
  parsePortableMemoryBundle,
  serializePortableMemoryBundle,
  verifyPortableMemoryRecall,
} from "./memory-portability-transfer.js";
import type { MemoryQuery } from "./types.js";

const HYBRID: MemoryQuery["retrieval"] = { mode: "hybrid" };

async function institutionalStore(): Promise<InMemoryMemoryStore> {
  const inner = new InMemoryMemoryStore();
  const store = createProvenanceStampingMemoryStore(inner, {
    source: "user",
    writerAgentId: "agent-finance",
    sessionId: "sess-1",
    now: () => "2026-07-28T00:00:00.000Z"
  });
  await store.put({ scope: "org", orgId: "acme", content: "vendor invoices above 50000 require two approvers", tags: ["policy"], importance: 0.95 });
  await store.put({ scope: "org", orgId: "acme", content: "we pay approved vendor invoices net-45", tags: ["policy"], importance: 0.9 });
  await store.put({ scope: "org", orgId: "acme", content: "the quarterly close is on the fifth business day", tags: ["calendar"], importance: 0.6 });
  return inner;
}

function clone(bundle: PortableMemoryBundle): PortableMemoryBundle {
  return JSON.parse(JSON.stringify(bundle)) as PortableMemoryBundle;
}

describe("portable memory — the seal", () => {
  it("seals a store into a chained bundle that verifies with NO store, NO network and NO keys", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega", now: () => "2026-07-28T01:00:00.000Z" });

    expect(bundle.protocol).toBe(OMEGA_PORTABLE_MEMORY_PROTOCOL);
    expect(bundle.manifest.recordCount).toBe(3);
    expect(bundle.manifest.provenanceStampedCount).toBe(3);
    expect(bundle.manifest.scopes).toEqual(["org"]);
    expect(bundle.operations.length).toBeGreaterThan(0);

    // The verifier is handed ONLY the parsed JSON. It touches nothing else.
    const roundTripped = JSON.parse(serializePortableMemoryBundle(bundle)) as unknown;
    const verification = verifyPortableMemoryBundle(roundTripped);
    expect(verification.ok).toBe(true);
    expect(verification.checkedEntries).toBe(3);
    expect(verification.violations).toEqual([]);
    expect(formatPortableMemoryVerification(verification)).toContain("OK");
  });

  it("is deterministic: exporting the same records twice with the same clock gives identical bytes", async () => {
    const store = await institutionalStore();
    const records = await store.list();
    const a = exportPortableMemoryBundle(records, { exporterId: "omega", now: () => "2026-07-28T01:00:00.000Z" });
    const b = exportPortableMemoryBundle(records, { exporterId: "omega", now: () => "2026-07-28T01:00:00.000Z" });
    expect(serializePortableMemoryBundle(a)).toBe(serializePortableMemoryBundle(b));
  });
});

describe("portable memory — offline tamper detection", () => {
  it("detects a ONE-CHARACTER edit to a memory and names the record", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });
    const tampered = clone(bundle);
    const target = tampered.entries[0]!;
    (target.record as { content: string }).content = target.record.content.replace("50000", "50001");

    const verification = verifyPortableMemoryBundle(tampered);
    expect(verification.ok).toBe(false);
    expect(verification.violations.map((item) => item.code)).toContain("content_hash_mismatch");
    expect(verification.violations.find((item) => item.code === "content_hash_mismatch")?.recordId).toBe(target.record.id);
  });

  it("detects a DELETED memory", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });
    const tampered = clone(bundle);
    (tampered as { entries: unknown[] }).entries = tampered.entries.filter((_, index) => index !== 1);
    const verification = verifyPortableMemoryBundle(tampered);
    expect(verification.ok).toBe(false);
    const codes = verification.violations.map((item) => item.code);
    expect(codes).toContain("manifest_count_mismatch");
    expect(codes).toContain("prev_hash_mismatch");
  });

  it("detects a REORDER even though every record is untouched", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });
    const tampered = clone(bundle);
    const entries = [...tampered.entries];
    [entries[0], entries[1]] = [entries[1]!, entries[0]!];
    (tampered as { entries: unknown[] }).entries = entries;
    const verification = verifyPortableMemoryBundle(tampered);
    expect(verification.ok).toBe(false);
    expect(verification.violations.map((item) => item.code)).toContain("non_contiguous_seq");
  });

  it("detects a STRIPPED provenance header — losing who told us is itself tampering", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });
    const tampered = clone(bundle);
    delete (tampered.entries[0]!.record as { metadata?: unknown }).metadata;
    const verification = verifyPortableMemoryBundle(tampered);
    expect(verification.ok).toBe(false);
    expect(verification.violations.map((item) => item.code)).toContain("provenance_stripped");
  });

  it("detects a RESEALED bundle: recomputing every hash to hide an edit still fails the seal", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });
    const tampered = clone(bundle);
    (tampered.entries[0]!.record as { content: string }).content = "vendor invoices need no approval at all";
    // The attacker rewrites only the seal, the cheapest forgery.
    (tampered.seal as { bundleHash: string }).bundleHash = "0".repeat(64);
    const verification = verifyPortableMemoryBundle(tampered);
    expect(verification.ok).toBe(false);
    const codes = verification.violations.map((item) => item.code);
    expect(codes).toContain("content_hash_mismatch");
    expect(codes).toContain("bundle_hash_mismatch");
  });

  it("detects an orphaned audit-log entry (records dropped, history kept)", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });
    const records = await store.list();
    const shortened = exportPortableMemoryBundle(records.slice(0, 1), {
      exporterId: "omega",
      operations: bundle.operations
    });
    const verification = verifyPortableMemoryBundle(shortened);
    expect(verification.ok).toBe(false);
    expect(verification.violations.map((item) => item.code)).toContain("operation_orphan");
  });

  it("rejects a foreign or malformed bundle without throwing", () => {
    expect(verifyPortableMemoryBundle(null).violations[0]!.code).toBe("malformed_bundle");
    expect(verifyPortableMemoryBundle({ protocol: "some-vendor-export/v1" }).violations[0]!.code).toBe("unknown_protocol");
    expect(parsePortableMemoryBundle("{not json").verification.violations[0]!.code).toBe("malformed_bundle");
  });
});

describe("portable memory — leaving actually works", () => {
  it("imports into a BRAND NEW store and reproduces recall rank-for-rank", async () => {
    const store = await institutionalStore();
    const probeQueries: MemoryQuery[] = [
      { text: "vendor invoice approval", scopes: ["org"], orgId: "acme", retrieval: HYBRID },
      { text: "quarterly close", scopes: ["org"], orgId: "acme", retrieval: HYBRID }
    ];
    const recallProbes = await captureMemoryRecallProbes(store, probeQueries);
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega", recallProbes });

    // The customer walks away with a JSON file and nothing else.
    const carried = serializePortableMemoryBundle(bundle);
    const { bundle: parsed, verification } = parsePortableMemoryBundle(carried);
    expect(verification.ok).toBe(true);

    const destination = new InMemoryMemoryStore();
    const result = await importPortableMemoryBundle(parsed, destination);
    expect(result.refused).toBe(false);
    expect(result.imported).toBe(3);

    const replay = await verifyPortableMemoryRecall(parsed!, destination);
    expect(replay.ok).toBe(true);
    for (const probe of replay.probes) {
      expect(probe.actualContents).toEqual(probe.expectedContents);
      expect(probe.actualContents.length).toBeGreaterThan(0);
    }
  });

  it("REFUSES to import a tampered bundle rather than partially applying it", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });
    const tampered = clone(bundle);
    (tampered.entries[1]!.record as { content: string }).content = "we pay vendors immediately, no approval";

    const destination = new InMemoryMemoryStore();
    const result = await importPortableMemoryBundle(tampered, destination);
    expect(result.refused).toBe(true);
    expect(result.imported).toBe(0);
    expect(await destination.list()).toHaveLength(0);
  });

  it("carries the provenance across the move: the imported record still names its writer", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });
    const destination = new InMemoryMemoryStore();
    await importPortableMemoryBundle(bundle, destination);
    const imported = await destination.list();
    for (const record of imported) {
      const provenance = record.metadata?.provenance as { writerAgentId?: string } | undefined;
      expect(provenance?.writerAgentId).toBe("agent-finance");
    }
  });

  it("detects a store that imported the records but ranks them DIFFERENTLY", async () => {
    const store = await institutionalStore();
    const probes = await captureMemoryRecallProbes(store, [
      { text: "vendor invoice approval", scopes: ["org"], orgId: "acme", retrieval: HYBRID }
    ]);
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega", recallProbes: probes });

    // A destination that drops one record: integrity of what arrived is fine, the MEMORY is not.
    const destination = new InMemoryMemoryStore();
    for (const entry of bundle.entries.slice(0, 1)) {
      const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = entry.record;
      await destination.put(rest);
    }
    const replay = await verifyPortableMemoryRecall(bundle, destination);
    expect(replay.ok).toBe(false);
  });

  it("exposes the seal as record metadata so an import can be cited later", async () => {
    const store = await institutionalStore();
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });
    const seal = portableMemorySealToJson(bundle);
    expect(seal.chainHead).toBe(bundle.seal.chainHead);
    expect(seal.recordCount).toBe(3);
  });
});

describe("portable memory — a store that has deleted records", () => {
  // Measured before the fix (2026-09-24): every case below failed verification with two
  // `operation_orphan` violations (the erased record's `record.put` and `record.delete`), and
  // `importPortableMemoryBundle` refused the bundle. A store that had ever forgotten anything could
  // not leave.
  const directories: string[] = [];
  afterAll(() => {
    for (const directory of directories) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const stores: Record<string, () => MemoryStore> = {
    InMemoryMemoryStore: () => new InMemoryMemoryStore(),
    FileMemoryStore: () => {
      const directory = mkdtempSync(join(tmpdir(), "omega-portable-deleted-"));
      directories.push(directory);
      return new FileMemoryStore(join(directory, "memory.json"));
    }
  };
  const erasures: Record<string, (store: MemoryStore, id: string) => Promise<unknown>> = {
    "a plain delete": (store, id) => store.delete(id),
    verifiablyDeleteMemory: (store, id) => verifiablyDeleteMemory(store, id)
  };
  const SECRET = "the vault code is 4417";

  async function storeWithAnErasure(storeName: string, erasureName: string) {
    const store = stores[storeName]!();
    const kept = await store.put({ scope: "user", ownerId: "alice", content: "alice prefers metric units", tags: [], importance: 0.5 });
    const other = await store.put({ scope: "user", ownerId: "alice", content: "alice works in lisbon", tags: [], importance: 0.5 });
    const erased = await store.put({ scope: "user", ownerId: "alice", content: SECRET, tags: [], importance: 0.5 });
    await erasures[erasureName]!(store, erased.id);
    return { store, kept, other, erased };
  }

  const cases = Object.keys(stores).flatMap((storeName) => Object.keys(erasures).map((erasureName) => [storeName, erasureName] as const));

  it.each(cases)("%s after %s: the export verifies, imports, and still carries the deletion", async (storeName, erasureName) => {
    const { store, erased } = await storeWithAnErasure(storeName, erasureName);
    const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "omega" });

    expect(bundle.entries.map((entry) => entry.record.content).sort()).toEqual(["alice prefers metric units", "alice works in lisbon"]);
    const verification = verifyPortableMemoryBundle(JSON.parse(serializePortableMemoryBundle(bundle)));
    expect(verification.violations).toEqual([]);
    expect(verification.ok).toBe(true);

    // The audit log travels whole: the erased record's history, ending in its delete, is the evidence
    // that it was removed rather than lost.
    const history = bundle.operations.filter((operation) => operation.memoryId === erased.id).map((operation) => operation.kind);
    expect(history).toEqual(["record.put", "record.delete"]);
    // A verifiable erasure's redaction survives the export; a plain delete keeps the content in the log
    // (and so in the bundle), exactly as it does in the store.
    expect(serializePortableMemoryBundle(bundle).includes(SECRET)).toBe(erasureName === "a plain delete");

    const destination = new InMemoryMemoryStore();
    const result = await importPortableMemoryBundle(parsePortableMemoryBundle(serializePortableMemoryBundle(bundle)).bundle, destination);
    expect(result.refused).toBe(false);
    expect(result.imported).toBe(2);
    expect((await destination.list()).map((record) => record.content).sort()).toEqual(["alice prefers metric units", "alice works in lisbon"]);
  });

  it("still names a record DROPPED from the entries while its history is kept", async () => {
    const { store, other, erased } = await storeWithAnErasure("InMemoryMemoryStore", "verifiablyDeleteMemory");
    const operations = await (store as InMemoryMemoryStore).listOperations();
    const dropped = exportPortableMemoryBundle(
      (await store.list()).filter((record) => record.id !== other.id),
      { exporterId: "omega", operations }
    );
    const orphans = verifyPortableMemoryBundle(dropped).violations.filter((violation) => violation.code === "operation_orphan");
    expect(orphans.map((violation) => violation.recordId)).toEqual([other.id]);
    expect(orphans.some((violation) => violation.recordId === erased.id)).toBe(false);
  });

  it("still names an erased record whose delete was stripped from the log", async () => {
    const { store, erased } = await storeWithAnErasure("InMemoryMemoryStore", "a plain delete");
    const operations = await (store as InMemoryMemoryStore).listOperations();
    const stripped = exportPortableMemoryBundle(await store.list(), {
      exporterId: "omega",
      operations: operations.filter((operation) => operation.kind !== "record.delete")
    });
    const verification = verifyPortableMemoryBundle(stripped);
    expect(verification.ok).toBe(false);
    expect(verification.violations.map((violation) => [violation.code, violation.recordId])).toEqual([["operation_orphan", erased.id]]);
  });

  it("does not accept a history that CONTINUES after the delete", async () => {
    const { store, erased } = await storeWithAnErasure("InMemoryMemoryStore", "a plain delete");
    const operations = await (store as InMemoryMemoryStore).listOperations();
    const afterDelete: MemoryOperation = { id: "memop_after", kind: "record.temporal", createdAt: "2026-09-24T00:00:00.000Z", memoryId: erased.id };
    const continued = exportPortableMemoryBundle(await store.list(), { exporterId: "omega", operations: [...operations, afterDelete] });
    const orphans = verifyPortableMemoryBundle(continued).violations.filter((violation) => violation.code === "operation_orphan");
    expect(orphans).toHaveLength(3);
    expect(orphans.every((violation) => violation.recordId === erased.id)).toBe(true);
  });
});

describe("portable memory — a record of a scope this release does not know", () => {
  it("refuses a sealed bundle holding a record whose scope is not a memory scope, naming the entry", async () => {
    // An earlier release stored any scope string; isMemoryRecord now requires one of the six names.
    // A bundle sealed over such a record verifies its hashes but not the record, so import refuses it whole.
    const store = await institutionalStore();
    const records = await store.list();
    const legacy = { ...records[0]!, scope: "team" } as unknown as (typeof records)[number];
    const bundle = exportPortableMemoryBundle([legacy, ...records.slice(1)], { exporterId: "omega" });

    const verification = verifyPortableMemoryBundle(bundle);
    expect(verification.ok).toBe(false);
    expect(verification.violations.map((violation) => [violation.code, violation.seq])).toEqual([["record_shape_invalid", 0]]);
    const destination = new InMemoryMemoryStore();
    const result = await importPortableMemoryBundle(bundle, destination);
    expect(result).toMatchObject({ refused: true, imported: 0 });
    expect(await destination.list()).toHaveLength(0);
  });
});
