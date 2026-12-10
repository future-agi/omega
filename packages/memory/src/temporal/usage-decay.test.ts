import { describe, expect, it } from "vitest";

import { citeMemoryUsage, readMemoryUsage, readRetentionClass, withMemoryUsage, withRetentionClass } from "./envelope.js";
import {
  DEFAULT_MAX_UNUSED_DAYS,
  decideTemporalRetention,
  resolveTemporalDecayConfig,
  scoreTemporalDecay,
  scoreTemporalDecayForMetadata,
  temporalDecayIsMonotoneDecreasing
} from "./usage-decay.js";
import { MemoryTemporalError } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = "2026-01-01T00:00:00.000Z";
const at = (days: number): string => new Date(Date.parse(T0) + days * DAY_MS).toISOString();

describe("weight FALLS with disuse — the term cognee does not have", () => {
  it("is strictly monotone decreasing with no new citation", () => {
    const input = { retentionClass: "taught" as const, anchoredAt: T0 };
    expect(temporalDecayIsMonotoneDecreasing(input, at(0), at(30))).toBe(true);
    expect(temporalDecayIsMonotoneDecreasing(input, at(30), at(90))).toBe(true);
    expect(temporalDecayIsMonotoneDecreasing(input, at(90), at(365))).toBe(true);
  });

  it("contrast: a monotonically-incremented counter can only go UP over the same interval", () => {
    // cognee's `apply_frequency_weights.py:18` adds a constant per touch and never decrements, so
    // this is what "weight" means there. Reproduced here as a two-line model so the difference is a
    // measured comparison, not an assertion about someone else's repo.
    const cogneeStyle = (touches: number): number => touches * 1.0;
    expect(cogneeStyle(3)).toBeGreaterThan(cogneeStyle(2));
    expect(cogneeStyle(3)).toBe(cogneeStyle(3)); // no time term at all: age cannot lower it

    const ours = (nowDays: number, cites: number): number =>
      scoreTemporalDecay({
        retentionClass: "taught",
        anchoredAt: T0,
        usage: { citedUses: cites, ...(cites > 0 ? { lastCitedAt: T0 } : {}) },
        now: at(nowDays)
      }).weight;
    // Same citation count, later instant -> LOWER weight. This is the whole difference.
    expect(ours(365, 3)).toBeLessThan(ours(0, 3));
  });

  it("halves at exactly one half-life of idle time", () => {
    const fresh = scoreTemporalDecay({ retentionClass: "operational", anchoredAt: T0, now: at(0) });
    const stale = scoreTemporalDecay({ retentionClass: "operational", anchoredAt: T0, now: at(7) });
    expect(fresh.halfLifeMs).toBe(7 * DAY_MS);
    expect(stale.weight / fresh.weight).toBeCloseTo(0.5, 10);
  });

  it("a citation RESETS the forgetting clock (spaced repetition)", () => {
    const neglected = scoreTemporalDecay({
      retentionClass: "taught",
      anchoredAt: T0,
      usage: { citedUses: 1, lastCitedAt: T0 },
      now: at(180)
    });
    const revisited = scoreTemporalDecay({
      retentionClass: "taught",
      anchoredAt: T0,
      usage: { citedUses: 1, lastCitedAt: at(179) },
      now: at(180)
    });
    expect(revisited.weight).toBeGreaterThan(neglected.weight);
    expect(revisited.idleMs).toBe(DAY_MS);
  });

  it("taught policy outranks a machine's operational note before any usage at all", () => {
    const taught = scoreTemporalDecay({ retentionClass: "taught", anchoredAt: T0, now: T0 });
    const derived = scoreTemporalDecay({ retentionClass: "derived", anchoredAt: T0, now: T0 });
    const operational = scoreTemporalDecay({ retentionClass: "operational", anchoredAt: T0, now: T0 });
    expect(taught.weight).toBeGreaterThan(derived.weight);
    expect(derived.weight).toBeGreaterThan(operational.weight);
  });

  it("citation boost has diminishing returns and cannot run away", () => {
    const weight = (cites: number): number =>
      scoreTemporalDecay({
        retentionClass: "taught",
        anchoredAt: T0,
        usage: { citedUses: cites, lastCitedAt: T0 },
        now: T0
      }).weight;
    expect(weight(1) - weight(0)).toBeGreaterThan(weight(100) - weight(99));
  });

  it("anti-popularity penalty: a hub-attached fact is damped", () => {
    const lonely = scoreTemporalDecay({
      retentionClass: "taught",
      anchoredAt: T0,
      usage: { citedUses: 0, linkedCount: 1 },
      now: T0
    });
    const hub = scoreTemporalDecay({
      retentionClass: "taught",
      anchoredAt: T0,
      usage: { citedUses: 0, linkedCount: 200 },
      now: T0
    });
    expect(hub.weight).toBeLessThan(lonely.weight);
    expect(hub.crowdingDivisor).toBeGreaterThan(1);
  });

  it("clock skew clamps to zero idle rather than rewarding a future-stamped memory", () => {
    const future = scoreTemporalDecay({ retentionClass: "taught", anchoredAt: at(10), now: at(0) });
    expect(future.idleMs).toBe(0);
    expect(future.recencyFactor).toBe(1);
  });
});

describe("citation is the signal, not retrieval", () => {
  it("citeMemoryUsage increments and stamps, starting from nothing", () => {
    const first = citeMemoryUsage(undefined, at(1));
    expect(first).toEqual({ citedUses: 1, lastCitedAt: at(1) });
    const second = citeMemoryUsage(first, at(2));
    expect(second).toEqual({ citedUses: 2, lastCitedAt: at(2) });
  });

  it("round-trips through metadata and fails closed on a malformed count", () => {
    const metadata = withMemoryUsage({ note: "kept" }, { citedUses: 3, lastCitedAt: at(1) });
    expect(metadata.note).toBe("kept");
    expect(readMemoryUsage(metadata)).toEqual({ citedUses: 3, lastCitedAt: at(1) });
    expect(() => readMemoryUsage({ omegaUsage: { citedUses: -1 } })).toThrow(MemoryTemporalError);
    expect(() => readMemoryUsage({ omegaUsage: { citedUses: 1.5 } })).toThrow(/integer >= 0/);
    expect(readMemoryUsage({})).toBeUndefined();
  });
});

describe("retention: usage-driven eviction, with one governance constraint", () => {
  const stale = { anchoredAt: T0, now: at(DEFAULT_MAX_UNUSED_DAYS + 10) };

  it("an uncited operational note past the window is an eviction CANDIDATE", () => {
    const decision = decideTemporalRetention({ retentionClass: "operational", ...stale });
    expect(decision.verdict).toBe("evict-candidate");
    expect(decision.reason).toContain("never cited");
  });

  it("taught institutional knowledge is NEVER auto-evictable, however long it sat unused", () => {
    // This is the deliberate departure from Codex's `max_unused_days`. A policy nobody asked about
    // for a year has not expired; it has merely not come up. Forgetting it would forget the asset.
    const decision = decideTemporalRetention({
      retentionClass: "taught",
      anchoredAt: T0,
      now: at(3650)
    });
    expect(decision.verdict).toBe("retain");
    expect(decision.reason).toContain("never auto-evictable");
  });

  it("derived memory is likewise retained", () => {
    expect(decideTemporalRetention({ retentionClass: "derived", ...stale }).verdict).toBe("retain");
  });

  it("one real citation saves an operational note", () => {
    const decision = decideTemporalRetention({
      retentionClass: "operational",
      ...stale,
      usage: { citedUses: 1, lastCitedAt: T0 }
    });
    expect(decision.verdict).toBe("retain");
    expect(decision.reason).toContain("earned its place");
  });

  it("a CONTESTED fact is retained: the evidence must outlive the dispute", () => {
    const decision = decideTemporalRetention({ retentionClass: "operational", ...stale, contested: true });
    expect(decision.verdict).toBe("retain");
    expect(decision.reason).toContain("unresolved contradiction");
  });

  it("a SUPERSEDED fact is retained: it is the record of what we used to believe", () => {
    const decision = decideTemporalRetention({ retentionClass: "operational", ...stale, superseded: true });
    expect(decision.verdict).toBe("retain");
    expect(decision.reason).toContain("used to believe");
  });

  it("inside the window it is retained, with the idle days stated", () => {
    const decision = decideTemporalRetention({
      retentionClass: "operational",
      anchoredAt: T0,
      now: at(DEFAULT_MAX_UNUSED_DAYS - 1)
    });
    expect(decision.verdict).toBe("retain");
    expect(decision.idleDays).toBeCloseTo(DEFAULT_MAX_UNUSED_DAYS - 1, 6);
  });
});

describe("metadata-driven scoring and config validation", () => {
  it("reads retention class off metadata and defaults to the evictable class", () => {
    expect(readRetentionClass(withRetentionClass(undefined, "taught"))).toBe("taught");
    expect(readRetentionClass(undefined)).toBe("operational");
    expect(readRetentionClass({ omegaRetentionClass: "nonsense" })).toBe("operational");
  });

  it("scores off a metadata bag, anchoring on the envelope's recordedAt when present", () => {
    const metadata = {
      ...withRetentionClass(undefined, "taught"),
      omegaTemporal: {
        protocol: "omega-memory-temporal/v1",
        validFrom: T0,
        recordedAt: at(100),
        coverage: "asserted"
      }
    };
    const score = scoreTemporalDecayForMetadata(metadata, T0, at(100));
    expect(score.retentionClass).toBe("taught");
    expect(score.idleMs).toBe(0); // anchored on recordedAt (day 100), not the fallback (day 0)
  });

  it("a bad knob throws instead of silently misranking", () => {
    expect(() => resolveTemporalDecayConfig({ citationBoost: -1 })).toThrow(/citationBoost/);
    expect(() => resolveTemporalDecayConfig({ maxUnusedDays: 0 })).toThrow(/maxUnusedDays/);
    expect(() => resolveTemporalDecayConfig({ retentionBase: { taught: 2 } })).toThrow(/retentionBase.taught/);
    expect(() => resolveTemporalDecayConfig({ idleHalfLifeMs: { taught: 0 } })).toThrow(/idleHalfLifeMs.taught/);
  });
});
