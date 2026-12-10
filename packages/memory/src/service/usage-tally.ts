/**
 * Validated-use reinforcement store (PM-PRD 4C.4 flow 2): the per-event usage tally that feeds the
 * decay law's spaced-repetition access boost.
 *
 * The freshness/decay law (`memory-read/decay.ts`) already carries a validated-use boost term —
 * `(1 + boostWeight * log2(1 + validatedUseCount))` — plus a recency-clock reset to `lastValidatedAt`.
 * But that term is DEAD unless a caller supplies a `usage` map: with no usage data every event scores
 * `validatedUseCount = 0`, i.e. exactly the un-reinforced law. This module is the caller that closes
 * the loop: it records, per event, how many times the memory has been VALIDATED-recalled or cited and
 * WHEN it was last validated, then projects that into the `ReadonlyMap<string, MemoryUsageStats>` the
 * read path consumes.
 *
 * Two commitments:
 *
 *  - **Only validated uses count.** There is no "on recall, bump" here. Reinforcement is an EXPLICIT
 *    call ({@link MemoryUsageTally.recordValidatedUse}) the host makes when recalled guidance actually
 *    proved out (executed / cited a ground-truth-backed step) — bare retrieval must never reinforce, or
 *    recall becomes a self-reinforcing loop (PRD 4C.4 flow 2). The decay module enforces the same law
 *    on its side (the boost only reads `validatedUseCount`).
 *  - **Backward-compatible.** With nothing recorded, {@link MemoryUsageTally.snapshot} is empty and the
 *    decay computation is byte-identical to today (every event: `validatedUseCount = 0`, no clock reset).
 *
 * Deterministic: `now` is injected, so the same sequence of `recordValidatedUse` calls yields the same
 * `lastValidatedAt` stamps — required because ranking is part of the versioned translator surface.
 */

import { nowIso } from "../internal/id.js";
import type { MemoryUsageStats } from "../read/index.js";

/** Options for {@link createMemoryUsageTally}. */
export interface MemoryUsageTallyOptions {
  /** Injected clock (ISO) for deterministic `lastValidatedAt` stamps. Defaults to wall-clock. */
  readonly now?: () => string;
}

/** A per-event validated-use tally that projects into the read path's `usage` map. */
export interface MemoryUsageTally {
  /**
   * Record ONE validated use of an event: increments its `validatedUseCount` and advances its
   * `lastValidatedAt` (spaced-repetition clock reset). `at` overrides the injected clock for
   * determinism. Returns the event's updated stats.
   */
  recordValidatedUse(eventId: string, at?: string): MemoryUsageStats;
  /** The current stats for one event, or `undefined` if it was never reinforced. */
  get(eventId: string): MemoryUsageStats | undefined;
  /** Number of distinct events with recorded usage. Zero ⇒ recall is byte-identical to the un-reinforced law. */
  readonly size: number;
  /** An immutable projection of the whole tally for the read path's `usage` argument. */
  snapshot(): ReadonlyMap<string, MemoryUsageStats>;
}

export function createMemoryUsageTally(options: MemoryUsageTallyOptions = {}): MemoryUsageTally {
  return new MemoryUsageTallyImpl(options);
}

class MemoryUsageTallyImpl implements MemoryUsageTally {
  private readonly byEvent = new Map<string, MemoryUsageStats>();
  private readonly now: () => string;

  constructor(options: MemoryUsageTallyOptions) {
    this.now = options.now ?? nowIso;
  }

  get size(): number {
    return this.byEvent.size;
  }

  recordValidatedUse(eventId: string, at?: string): MemoryUsageStats {
    const lastValidatedAt = at ?? this.now();
    const prior = this.byEvent.get(eventId);
    const next: MemoryUsageStats = {
      validatedUseCount: (prior?.validatedUseCount ?? 0) + 1,
      lastValidatedAt
    };
    this.byEvent.set(eventId, next);
    return next;
  }

  get(eventId: string): MemoryUsageStats | undefined {
    return this.byEvent.get(eventId);
  }

  snapshot(): ReadonlyMap<string, MemoryUsageStats> {
    // A defensive copy: the read path must not be able to mutate the live tally, and each entry is
    // already a frozen-shaped plain object we never mutate in place (recordValidatedUse replaces it).
    return new Map(this.byEvent);
  }
}
