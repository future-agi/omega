import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MEMORY_OPERATION_KINDS,
  assertPersistableMemoryRecord,
  memoryAdmissionVerdict,
  partitionMemoryRecordsByTemporalVisibility,
  searchMemoryRecords
} from "./stores/memory.js";
import {
  adjudicateTemporalWrite,
  createBitemporalEnvelope,
  planSupersession,
  withBitemporalEnvelope,
  withRetentionClass
} from "./temporal/index.js";
import type { MemoryRecord } from "./types.js";

/**
 * The wiring test. `bitemporal.test.ts` proves the LAW; this proves the RECORD STORE actually
 * applies it — that a query with `asOf` goes through `memoryAdmissionVerdict` and changes which
 * records `searchMemoryRecords` returns.
 *
 * The scenario is a policy that CHANGED, learned four days late:
 *   held      : "two approvers above $10,000", valid from 2025-11-01, recorded 2025-11-03
 *   successor : "two approvers above  $2,500", valid from 2026-03-01, recorded 2026-03-05
 */

const HELD_ENVELOPE = createBitemporalEnvelope({
  validFrom: "2025-11-01T00:00:00.000Z",
  recordedAt: "2025-11-03T00:00:00.000Z",
  coverage: "asserted"
});
const SUCCESSOR_ENVELOPE = createBitemporalEnvelope({
  validFrom: "2026-03-01T00:00:00.000Z",
  recordedAt: "2026-03-05T00:00:00.000Z",
  coverage: "asserted"
});
const PLAN = planSupersession(
  { id: "policy-v1", envelope: HELD_ENVELOPE, authority: "human" },
  { id: "policy-v2", envelope: SUCCESSOR_ENVELOPE, authority: "human" }
);

const NOW = "2026-07-28T00:00:00.000Z";
const JANUARY = "2026-01-15T00:00:00.000Z";

// Ids are pinned (rather than minted by `createMemoryRecord`) because the supersession pointers
// reference them; every record still goes through the real `assertPersistableMemoryRecord` write
// gate, so nothing here is a shape the store would refuse.
function policyRecord(id: string, content: string, metadata: Record<string, unknown>): MemoryRecord {
  return assertPersistableMemoryRecord({
    id,
    scope: "workspace",
    workspaceId: "acme",
    kind: "semantic",
    content,
    tags: ["policy", "approval"],
    importance: 0.9,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    metadata: metadata as MemoryRecord["metadata"]
  });
}

const V1 = policyRecord(
  "policy-v1",
  "Vendor invoices above $10,000 require two approvers.",
  withRetentionClass(withBitemporalEnvelope(undefined, PLAN.heldEnvelope), "taught")
);
const V2 = policyRecord(
  "policy-v2",
  "Vendor invoices above $2,500 require two approvers.",
  withRetentionClass(withBitemporalEnvelope(undefined, PLAN.incomingEnvelope), "taught")
);
const UNTIMED = policyRecord("note-untimed", "Vendor invoices are paid net-30.", { note: "no envelope" });

const CORPUS = [V1, V2, UNTIMED];
const BASE_QUERY = {
  text: "vendor invoice approvers threshold",
  scopes: ["workspace" as const],
  workspaceId: "acme",
  limit: 10
};

describe("as-of recall through the real record store", () => {
  it("DEFAULT recall (no asOf) returns only the policy in force", () => {
    const hits = searchMemoryRecords([...CORPUS], BASE_QUERY);
    const ids = hits.map((hit) => hit.record.id);
    expect(ids).toContain("policy-v2");
    expect(ids).not.toContain("policy-v1");
  });

  it("REPLAY as of January returns the policy that held THEN, and withholds the successor", () => {
    const hits = searchMemoryRecords([...CORPUS], {
      ...BASE_QUERY,
      asOf: { validTime: JANUARY, transactionTime: JANUARY }
    });
    const ids = hits.map((hit) => hit.record.id);
    expect(ids).toContain("policy-v1");
    expect(ids).not.toContain("policy-v2");
  });

  it("the two time axes give DIFFERENT answers on 2026-03-03", () => {
    // The new rule was in force in the world on March 3rd, but we did not learn it until March 5th.
    const world = searchMemoryRecords([...CORPUS], {
      ...BASE_QUERY,
      asOf: { validTime: "2026-03-03T00:00:00.000Z", transactionTime: NOW }
    }).map((hit) => hit.record.id);
    const belief = searchMemoryRecords([...CORPUS], {
      ...BASE_QUERY,
      asOf: { validTime: "2026-03-03T00:00:00.000Z", transactionTime: "2026-03-03T00:00:00.000Z" }
    }).map((hit) => hit.record.id);

    expect(world).toContain("policy-v2");
    expect(world).not.toContain("policy-v1");
    // Same world instant, different belief instant, different answer. A single-clock store cannot
    // produce these two answers from one corpus.
    expect(belief).toContain("policy-v1");
    expect(belief).not.toContain("policy-v2");
  });

  it("the superseded record is WITHHELD, not destroyed, and says why", () => {
    const verdict = memoryAdmissionVerdict(V1, BASE_QUERY);
    expect(verdict.admitted).toBe(false);
    expect(verdict.gate).toBe("temporal_out_of_view");
    expect(verdict.detail).toContain("no-longer-valid");
    expect(verdict.detail).toContain("superseded by policy-v2");

    const partition = partitionMemoryRecordsByTemporalVisibility(CORPUS, {
      validTime: NOW,
      transactionTime: NOW
    });
    expect(partition.visible.map((record) => record.id).sort()).toEqual(["note-untimed", "policy-v2"]);
    expect(partition.withheld).toHaveLength(1);
    // Still holds its full content. This is the assertion an overwriting store cannot make.
    expect(partition.withheld[0]?.record.content).toContain("$10,000");
  });

  it("`temporal_out_of_view` is a SEPARATE gate from `expired`", () => {
    // Collapsing them would make a superseded fact look like junk whose TTL elapsed, and a TTL
    // sweep would then delete the only evidence of what we used to believe.
    const ttlExpired = policyRecord("ttl", "old note", { expiresAt: "2020-01-01T00:00:00.000Z" });
    expect(memoryAdmissionVerdict(ttlExpired, BASE_QUERY).gate).toBe("expired");
    expect(memoryAdmissionVerdict(V1, BASE_QUERY).gate).toBe("temporal_out_of_view");
  });

  it("un-enveloped records survive every replay and are labelled `untimed`", () => {
    for (const asOf of [{ validTime: JANUARY }, { validTime: NOW }, { validTime: "1999-01-01T00:00:00.000Z" }]) {
      const ids = searchMemoryRecords([...CORPUS], { ...BASE_QUERY, text: "net-30", asOf }).map(
        (hit) => hit.record.id
      );
      expect(ids).toContain("note-untimed");
    }
    const hit = searchMemoryRecords([...CORPUS], { ...BASE_QUERY, text: "net-30", asOf: { validTime: NOW } }).find(
      (candidate) => candidate.record.id === "note-untimed"
    );
    expect(hit?.temporal).toMatchObject({ visible: true, coverage: "untimed", reason: "untimed-visible" });
  });

  it("carries `contested` on the hit when an unresolved decision touches the fact", () => {
    const disputed = policyRecord(
      "policy-disputed",
      "Vendor invoices above $500 require two approvers.",
      withBitemporalEnvelope(
        undefined,
        createBitemporalEnvelope({
          validFrom: "2026-07-01T00:00:00.000Z",
          recordedAt: "2026-07-01T00:00:00.000Z",
          openDecisionId: "decision-77",
          coverage: "observed"
        })
      )
    );
    const hit = searchMemoryRecords([disputed], { ...BASE_QUERY, asOf: { validTime: NOW } })[0];
    expect(hit?.temporal).toMatchObject({ visible: true, contested: true });
  });

  it("BACKWARD COMPATIBILITY: an un-enveloped corpus with no asOf is byte-identical", () => {
    const plain = [
      policyRecord("plain-a", "alpha vendor invoice", {}),
      policyRecord("plain-b", "beta vendor invoice", {})
    ].map((record) => ({ ...record, scope: "global" as const }));
    const hits = searchMemoryRecords([...plain], { text: "vendor invoice", scopes: ["global"] });
    expect(hits).toHaveLength(2);
    for (const hit of hits) {
      expect(hit.temporal).toBeUndefined();
    }
  });
});

describe("the full lifecycle through a live store", () => {
  /**
   * The whole loop with no pre-baked envelopes: teach a policy, learn its successor months later,
   * adjudicate, apply the plan through the store's own id-preserving write, then replay.
   */
  async function seededStore(): Promise<{
    store: InMemoryMemoryStore;
    v1Id: string;
    v2Id: string;
  }> {
    const store = new InMemoryMemoryStore();
    const v1 = await store.put({
      scope: "workspace",
      workspaceId: "acme",
      kind: "semantic",
      content: "Vendor invoices above $10,000 require two approvers.",
      tags: ["policy", "approval"],
      importance: 0.9,
      metadata: withRetentionClass(withBitemporalEnvelope(undefined, HELD_ENVELOPE), "taught")
    });
    const v2 = await store.put({
      scope: "workspace",
      workspaceId: "acme",
      kind: "semantic",
      content: "Vendor invoices above $2,500 require two approvers.",
      tags: ["policy", "approval"],
      importance: 0.9,
      metadata: withRetentionClass(withBitemporalEnvelope(undefined, SUCCESSOR_ENVELOPE), "taught")
    });

    // Adjudicate: clean succession from an equally authoritative source resolves automatically,
    // and STILL writes a decision record.
    const { decision, plan } = adjudicateTemporalWrite({
      id: "decision-live-1",
      openedAt: "2026-03-05T00:00:00.000Z",
      scopeKey: "workspace:acme",
      held: { id: v1.id, envelope: HELD_ENVELOPE, authority: "human" },
      incoming: { id: v2.id, envelope: SUCCESSOR_ENVELOPE, authority: "human" },
      basis: "content-key",
      subjectKey: "vendor.approval-threshold",
      heldSummary: "two approvers above $10,000",
      incomingSummary: "two approvers above $2,500"
    });
    expect(decision.status).toBe("resolved");
    expect(plan).toBeDefined();

    await store.applyTemporalEnvelope(v1.id, plan!.heldEnvelope, { actor: "test" });
    await store.applyTemporalEnvelope(v2.id, plan!.incomingEnvelope, { actor: "test" });
    return { store, v1Id: v1.id, v2Id: v2.id };
  }

  it("current recall returns the policy in force; January replay returns the one that held then", async () => {
    const { store, v1Id, v2Id } = await seededStore();

    const current = (await store.search(BASE_QUERY)).map((hit) => hit.record.id);
    expect(current).toContain(v2Id);
    expect(current).not.toContain(v1Id);

    const replayed = (
      await store.search({ ...BASE_QUERY, asOf: { validTime: JANUARY, transactionTime: JANUARY } })
    ).map((hit) => hit.record.id);
    expect(replayed).toContain(v1Id);
    expect(replayed).not.toContain(v2Id);
  });

  it("nothing was deleted and no content was rewritten to make that happen", async () => {
    const { store, v1Id } = await seededStore();
    const all = await store.list();
    expect(all).toHaveLength(2);
    const v1 = all.find((record) => record.id === v1Id);
    expect(v1?.content).toBe("Vendor invoices above $10,000 require two approvers.");
    expect(v1?.importance).toBe(0.9);
    expect(v1?.tags).toEqual(["policy", "approval"]);
  });

  it("applyTemporalEnvelope refuses an unknown id rather than pretending it closed an interval", async () => {
    const store = new InMemoryMemoryStore();
    expect(await store.applyTemporalEnvelope("no-such-record", HELD_ENVELOPE)).toBeUndefined();
  });
});

/**
 * `record.temporal` exists so the audit chain can tell "someone stored a fact" apart from "someone
 * changed when a fact is considered to hold". That distinction is worth nothing if the entry does
 * not survive being written to disk and read back.
 *
 * It did not. The kind was added to the `MemoryOperationKind` union alone, while the load-time guard
 * `isMemoryOperationKind` still listed the ten kinds that predated it — and `FileMemoryStore`'s
 * loader FILTERS the persisted operation log through that guard. So the higher-privilege operation
 * was written, flushed, and then silently dropped by the next reader, with no error anywhere. The
 * same drift broke `@omega/cli`'s build outright (its own copy of the kind list no longer satisfied
 * the widened union), which is how it was found.
 */
describe("a temporal audit entry survives the round trip that a copied kind list broke", () => {
  const roots: string[] = [];
  const newStorePath = (): string => {
    const root = mkdtempSync(join(tmpdir(), "omega-temporal-audit-"));
    roots.push(root);
    return join(root, "memory.json");
  };
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it("reloads the record.temporal operation instead of dropping it on the floor", async () => {
    const path = newStorePath();
    const writer = new FileMemoryStore(path, { encryption: false });
    const record = await writer.put({
      scope: "workspace",
      workspaceId: "acme",
      kind: "semantic",
      content: "Vendor invoices above $10,000 require two approvers.",
      tags: ["policy"],
      importance: 0.9,
      metadata: withBitemporalEnvelope(undefined, HELD_ENVELOPE)
    });
    expect(await writer.applyTemporalEnvelope(record.id, SUCCESSOR_ENVELOPE, { actor: "test" })).toBeDefined();
    expect((await writer.listOperations()).map((operation) => operation.kind)).toContain("record.temporal");

    // A SECOND store over the same file: this is the reader whose guard silently deleted the entry.
    const reloaded = await new FileMemoryStore(path, { encryption: false }).listOperations();
    expect(reloaded.map((operation) => operation.kind)).toContain("record.temporal");
    expect(reloaded.find((operation) => operation.kind === "record.temporal")).toMatchObject({
      memoryId: record.id
    });
  });

  it("admits every declared kind, so the guard cannot fall behind the list again", async () => {
    const path = newStorePath();
    const store = new FileMemoryStore(path, { encryption: false });
    await store.put({
      scope: "workspace",
      workspaceId: "acme",
      kind: "semantic",
      content: "seed",
      tags: ["seed"],
      importance: 0.5
    });
    const admitted = await store.listOperations();
    expect(admitted.length).toBeGreaterThan(0);

    // The guard is private; exercise it through the only door it has — a persisted log holding one
    // operation of every declared kind, read back by a fresh store.
    const forged = MEMORY_OPERATION_KINDS.map((kind, index) => ({
      id: `forged-${index}`,
      kind,
      createdAt: "2026-07-28T00:00:00.000Z"
    }));
    const { readFileSync, writeFileSync } = await import("node:fs");
    const raw = JSON.parse(readFileSync(path, "utf8")) as { operations?: unknown[] };
    writeFileSync(path, JSON.stringify({ ...raw, operations: forged }, null, 2));

    const reloaded = await new FileMemoryStore(path, { encryption: false }).listOperations();
    expect([...new Set(reloaded.map((operation) => operation.kind))].sort()).toEqual(
      [...MEMORY_OPERATION_KINDS].sort()
    );
  });
});
