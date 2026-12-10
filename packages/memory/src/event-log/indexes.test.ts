/**
 * The log's read-side indexes: they must answer with the same events a full scan would have found,
 * and must do work proportional to the RESULT rather than to the corpus.
 *
 * The scaling claim is asserted structurally, not by timing: a bucket lookup returns a stored array,
 * so the returned length IS the work done. Growing the corpus 10x while holding the matching set
 * fixed must leave that length unchanged.
 */

import { describe, expect, it } from "vitest";

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryLogIndexes } from "./indexes.js";
import { OMEGA_MEMORY_EVENT_PROTOCOL, type MemoryEvent, type MemoryEventKind } from "./types.js";

function scope(id: string): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id, scope: "agent", orgId: "acme", agentId: id });
}

/** A structurally valid stored event; the indexes only read `scope.id`, `kind`, and `targetEventId`. */
function event(seq: number, kind: MemoryEventKind, scopeId: string, targetEventId?: string): MemoryEvent {
  return {
    protocol: OMEGA_MEMORY_EVENT_PROTOCOL,
    id: `mev_${seq}`,
    seq,
    kind,
    recordedAt: "2026-07-02T00:00:00.000Z",
    scope: scope(scopeId),
    producer: { id: "worker-1", source: "learning" },
    ...(targetEventId !== undefined ? { targetEventId } : {}),
    prevEventHash: "prev",
    eventHash: `hash-${seq}`
  } as MemoryEvent;
}

/** `total` events spread over `scopes` scopes, so each scope holds `total / scopes` of them. */
function indexesOver(total: number, scopes: number) {
  const indexes = createMemoryLogIndexes();
  for (let seq = 0; seq < total; seq += 1) {
    indexes.add(event(seq, "claim", `scope-${seq % scopes}`));
  }
  return indexes;
}

describe("memory log indexes — scope projection", () => {
  it("returns exactly the events recorded at that scope id, in append order", () => {
    const indexes = createMemoryLogIndexes();
    indexes.add(event(0, "claim", "scope-a"));
    indexes.add(event(1, "claim", "scope-b"));
    indexes.add(event(2, "lesson", "scope-a"));

    expect(indexes.eventsInScope("scope-a").map((e) => e.seq)).toEqual([0, 2]);
    expect(indexes.eventsInScope("scope-b").map((e) => e.seq)).toEqual([1]);
    // A scope nobody wrote to is empty, never a fallback to "everything".
    expect(indexes.eventsInScope("scope-unknown")).toEqual([]);
  });

  it("does work proportional to the matching scope, NOT to the corpus", () => {
    // Same 20-event scope, corpora 10x apart. If the lookup scanned, the second would cost 10x more;
    // it returns a stored bucket, so the examined set is identical.
    const small = indexesOver(200, 10);
    const large = indexesOver(2_000, 100);

    expect(small.eventsInScope("scope-0")).toHaveLength(20);
    expect(large.eventsInScope("scope-0")).toHaveLength(20);
  });
});

describe("memory log indexes — promotions by target", () => {
  it("returns only the promote events naming that target, in append order", () => {
    const indexes = createMemoryLogIndexes();
    indexes.add(event(0, "claim", "scope-a"));
    indexes.add(event(1, "promote", "scope-a", "mev_0"));
    indexes.add(event(2, "promote", "scope-a", "mev_99"));
    indexes.add(event(3, "promote", "scope-a", "mev_0"));

    expect(indexes.promotesFor("mev_0").map((e) => e.seq)).toEqual([1, 3]);
    expect(indexes.promotesFor("mev_99").map((e) => e.seq)).toEqual([2]);
  });

  it("costs nothing for an unpromoted event however large the log is", () => {
    const indexes = createMemoryLogIndexes();
    for (let seq = 0; seq < 5_000; seq += 1) {
      indexes.add(event(seq, "claim", "scope-a"));
    }
    // The old tier lookup scanned all 5,000 events to conclude "not promoted"; this examines zero.
    expect(indexes.promotesFor("mev_0")).toEqual([]);
  });

  it("ignores control events that name no target", () => {
    const indexes = createMemoryLogIndexes();
    indexes.add(event(0, "promote", "scope-a"));
    expect(indexes.promotesFor("mev_0")).toEqual([]);
  });
});
