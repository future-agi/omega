// Two memory-gap proofs against the REAL gate (real event log + real ACL + real packer), never a mock:
//
//   1. VALIDATED-USE REINFORCEMENT (dead code before): a memory that is validated-recalled/cited re-earns
//      freshness. Two identical-tier events rank newest-first by decay; after reinforcing the OLDER one,
//      it outranks the newer un-used one on the next recall — proof the decay law's access-boost term is
//      now populated (a per-event usage tally threaded into the pack) rather than always 0.
//
//   2. HIERARCHICAL ACL AT THE RUNTIME GATE: an INHERITED grant on an ancestor scope (`org:acme`) lets a
//      descendant scope (`org:acme/team:research/agent:a1`) write+recall at agent runtime — the same
//      filesystem inheritance the admin service honors, now enforced on the hot path. A revoke UP the tree
//      denies the next write+recall, fail-closed.

import { describe, expect, it } from "vitest";

import { createMemoryEventLog } from "../event-log/index.js";
import type { OmegaMemoryScopeRef } from "../contracts.js";
import { createManagedMemoryGate } from "./gate.js";
import { ManagedMemoryError } from "./errors.js";
import { createMemoryUsageTally } from "./usage-tally.js";

/** A deterministic monotonic ISO clock advancing one hour per tick (later events are strictly newer). */
function clock(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 6, 4, tick++, 0, 0)).toISOString();
}

function scopeRef(id: string, agentId: string): OmegaMemoryScopeRef {
  return { protocol: "omega-memory-scope-ref/v0", id, scope: "process", agentId } as OmegaMemoryScopeRef;
}

function rankOf(items: readonly { readonly citation: { readonly eventId: string } }[], eventId: string): number {
  return items.findIndex((item) => item.citation.eventId === eventId);
}

// --- 1. Validated-use reinforcement re-ranks a proven-useful memory ---------------------

describe("memory usage tally (validated-use store)", () => {
  it("increments the validated-use count and advances lastValidatedAt only on explicit record", () => {
    let t = 0;
    const tally = createMemoryUsageTally({ now: () => `2026-07-0${++t}T00:00:00.000Z` });
    expect(tally.size).toBe(0);
    expect(tally.get("e1")).toBeUndefined(); // bare retrieval never reinforces.

    const first = tally.recordValidatedUse("e1");
    expect(first.validatedUseCount).toBe(1);
    expect(first.lastValidatedAt).toBe("2026-07-01T00:00:00.000Z");

    const second = tally.recordValidatedUse("e1");
    expect(second.validatedUseCount).toBe(2);
    expect(second.lastValidatedAt).toBe("2026-07-02T00:00:00.000Z"); // clock advanced → reset.

    // An explicit `at` overrides the clock (deterministic decay input).
    const pinned = tally.recordValidatedUse("e1", "2025-01-01T00:00:00.000Z");
    expect(pinned.validatedUseCount).toBe(3);
    expect(pinned.lastValidatedAt).toBe("2025-01-01T00:00:00.000Z");

    expect(tally.size).toBe(1);
    const snap = tally.snapshot();
    expect(snap.get("e1")?.validatedUseCount).toBe(3);
    // Snapshot is a copy: a later record does not mutate an already-taken snapshot.
    tally.recordValidatedUse("e2");
    expect(snap.has("e2")).toBe(false);
    expect(tally.size).toBe(2);
  });
});

describe("memory gate — validated-use reinforcement re-ranks recall (PRD 4C.4)", () => {
  it("a validated-recalled memory outranks an identical un-used one on the next recall", async () => {
    const now = clock();
    const eventLog = createMemoryEventLog({ now });
    const gate = createManagedMemoryGate({ eventLog, now });
    const scope = scopeRef("scope-reinforce", "a1");
    gate.grant(scope, "a1", ["read", "write"]);

    // Two same-tier events; B is written AFTER A, so pure decay ranks B (newer) above A.
    const older = gate.write({ principalId: "a1", scope, content: { text: "older memory: prefer approach X" } });
    const newer = gate.write({ principalId: "a1", scope, content: { text: "newer memory: prefer approach Y" } });

    const at = "2026-07-10T00:00:00.000Z"; // evaluation instant well within the decay half-life.

    // Baseline: no usage recorded → newest-first, so the newer event ranks ahead of the older.
    const before = await gate.recall({ principalId: "a1", scope, now: at });
    expect(rankOf(before.items, newer.id)).toBeLessThan(rankOf(before.items, older.id));

    // Reinforce the OLDER event: it was recalled and PROVED OUT (validated). lastValidatedAt is set
    // strictly newer than the newer event's recordedAt, so its freshness clock resets past it.
    gate.recordValidatedUse(older.id, "2026-07-09T00:00:00.000Z");

    // Next recall: the reinforced older memory now outranks the newer un-used one (boost + clock reset).
    const after = await gate.recall({ principalId: "a1", scope, now: at });
    expect(rankOf(after.items, older.id)).toBeLessThan(rankOf(after.items, newer.id));
    // Reinforcement only re-orders; it never drops the un-used memory.
    expect(after.items.length).toBe(before.items.length);
  });

  it("no usage recorded ⇒ recall ranking is identical to the un-reinforced law (strict superset)", async () => {
    const now = clock();
    const eventLog = createMemoryEventLog({ now });
    const gate = createManagedMemoryGate({ eventLog, now });
    const scope = scopeRef("scope-plain", "a1");
    gate.grant(scope, "a1", ["read", "write"]);
    const a = gate.write({ principalId: "a1", scope, content: { text: "first memory padded padded" } });
    const b = gate.write({ principalId: "a1", scope, content: { text: "second memory padded padded" } });

    const at = "2026-07-10T00:00:00.000Z";
    const packed = await gate.recall({ principalId: "a1", scope, now: at });
    // Newest-first, no boost anywhere: b before a, exactly as before this feature existed.
    expect(rankOf(packed.items, b.id)).toBeLessThan(rankOf(packed.items, a.id));
  });
});

// --- 2. Hierarchical ACL inheritance at the runtime gate --------------------------------

const ORG = "org:acme";
const LEAF = "org:acme/team:research/agent:a1";

describe("memory gate — hierarchical ACL inheritance on the hot path (Phase 18 / P-C4)", () => {
  it("an inherited ancestor grant lets a descendant scope write+recall; a revoke up the tree denies it", async () => {
    const now = clock();
    const eventLog = createMemoryEventLog({ now });
    const gate = createManagedMemoryGate({ eventLog, now });
    const leaf = scopeRef(LEAF, "a1");

    // Fail-closed BEFORE any grant: the descendant scope is denied.
    expect(() => gate.write({ principalId: "a1", scope: leaf, content: { text: "x" } })).toThrow(ManagedMemoryError);
    await expect(gate.recall({ principalId: "a1", scope: leaf })).rejects.toThrow(/denied/i);

    // Grant read+write on the ANCESTOR org node, INHERITED — it must reach the descendant agent scope.
    gate.grant(ORG, "a1", ["read", "write"], { inherited: true });

    const decision = gate.evaluate("a1", leaf, "read");
    expect(decision.allowed).toBe(true);
    expect(decision.grantedVia).toBe(ORG); // proof the grant bit via inheritance, not a direct grant.

    // The descendant scope's write lands and its recall is bounded — inheritance enforced at runtime.
    const event = gate.write({ principalId: "a1", scope: leaf, content: { text: "inherited write" } });
    expect(event.producer.id).toBe("a1");
    expect((await gate.recall({ principalId: "a1", scope: leaf })).items.length).toBe(1);

    // Revoke UP THE TREE → the descendant's next write + recall are denied (fail-closed enforcement).
    gate.revoke(ORG, "a1");
    expect(gate.evaluate("a1", leaf, "read").allowed).toBe(false);
    expect(() => gate.write({ principalId: "a1", scope: leaf, content: { text: "after revoke" } })).toThrow(/denied/i);
    await expect(gate.recall({ principalId: "a1", scope: leaf })).rejects.toThrow(/denied/i);
  });

  it("a NON-inherited ancestor grant does NOT reach a descendant (inheritance is opt-in)", () => {
    const now = clock();
    const eventLog = createMemoryEventLog({ now });
    const gate = createManagedMemoryGate({ eventLog, now });
    const leaf = scopeRef(LEAF, "a1");

    // Default (no inherited flag) grant on the ancestor: it stays on the org node only.
    gate.grant(ORG, "a1", ["read", "write"]);
    // Register the descendant so it is a known node, then confirm the ancestor grant does not reach it.
    gate.ensureScope(leaf);
    expect(gate.evaluate("a1", leaf, "read").allowed).toBe(false);
    // The org node itself is still directly readable by the grantee.
    expect(gate.evaluate("a1", ORG, "read").allowed).toBe(true);
  });

  it("opaque (non-path) scope ids stay flat roots with no inheritance (byte-identical to before)", async () => {
    const now = clock();
    const eventLog = createMemoryEventLog({ now });
    const gate = createManagedMemoryGate({ eventLog, now });
    const opaque = scopeRef("scope-opaque", "a1");
    gate.grant(opaque, "a1", ["read", "write"]);
    gate.write({ principalId: "a1", scope: opaque, content: { text: "flat memory" } });
    expect((await gate.recall({ principalId: "a1", scope: opaque })).items.length).toBe(1);
    // An opaque id is its own root: it has no ancestor a grant could inherit from, so a grant on some
    // other opaque id never leaks in.
    const other = scopeRef("scope-other", "a2");
    gate.grant(other, "a2", ["read", "write"], { inherited: true });
    expect(gate.evaluate("a1", other, "read").allowed).toBe(false);
  });
});
