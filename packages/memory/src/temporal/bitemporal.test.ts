import { describe, expect, it } from "vitest";

import {
  createBitemporalEnvelope,
  readBitemporalEnvelope,
  withBitemporalEnvelope
} from "./envelope.js";
import {
  currentAsOf,
  evaluateTemporalVisibility,
  followSupersessionChain,
  partitionByTemporalVisibility
} from "./visibility.js";
import {
  classifyTemporalRelationship,
  findValidTimeDiscontinuity,
  planSupersession
} from "./supersede.js";
import { MemoryTemporalError, type BitemporalEnvelope } from "./types.js";

/**
 * The worked example used throughout: an approval threshold that CHANGED, where the change was
 * learned four days after it took effect. The four-day lag is the whole point — it is the only
 * configuration in which valid time and transaction time give different answers, so a test suite
 * that stamps both from the same instant proves nothing about a bi-temporal store.
 */
const HELD = createBitemporalEnvelope({
  validFrom: "2025-11-01T00:00:00.000Z",
  recordedAt: "2025-11-03T00:00:00.000Z",
  coverage: "asserted"
});
const INCOMING = createBitemporalEnvelope({
  validFrom: "2026-03-01T00:00:00.000Z", // took effect
  recordedAt: "2026-03-05T00:00:00.000Z", // we found out, four days late
  coverage: "asserted"
});

describe("envelope codec", () => {
  it("round-trips through a metadata bag", () => {
    const metadata = withBitemporalEnvelope({ other: "kept" }, HELD);
    expect(metadata.other).toBe("kept");
    expect(readBitemporalEnvelope(metadata)).toEqual(HELD);
  });

  it("returns undefined for a bag with no envelope (pre-existing records stay legal)", () => {
    expect(readBitemporalEnvelope(undefined)).toBeUndefined();
    expect(readBitemporalEnvelope({ importance: 0.5 })).toBeUndefined();
  });

  it("THROWS on a malformed envelope rather than treating it as always-visible", () => {
    // The accept-then-misread asymmetry: an unparseable temporal claim must not become the most
    // permissive value in the system.
    expect(() => readBitemporalEnvelope({ omegaTemporal: { protocol: "something-else" } })).toThrow(
      MemoryTemporalError
    );
    expect(() =>
      readBitemporalEnvelope({
        omegaTemporal: { protocol: "omega-memory-temporal/v1", validFrom: "not-a-date", recordedAt: "2026-01-01T00:00:00.000Z", coverage: "observed" }
      })
    ).toThrow(/parseable ISO-8601/);
  });

  it("rejects a backwards valid interval and a belief that precedes learning", () => {
    expect(() =>
      createBitemporalEnvelope({
        validFrom: "2026-03-01T00:00:00.000Z",
        validTo: "2026-01-01T00:00:00.000Z",
        recordedAt: "2026-03-01T00:00:00.000Z"
      })
    ).toThrow(/validTo must be strictly after validFrom/);
    expect(() =>
      createBitemporalEnvelope({
        validFrom: "2026-03-01T00:00:00.000Z",
        recordedAt: "2026-03-05T00:00:00.000Z",
        invalidatedAt: "2026-03-01T00:00:00.000Z"
      })
    ).toThrow(/cannot stop believing a fact before learning it/);
  });

  it("refuses a supersession pointer without a belief-time close", () => {
    expect(() =>
      createBitemporalEnvelope({
        validFrom: "2025-11-01T00:00:00.000Z",
        recordedAt: "2025-11-03T00:00:00.000Z",
        supersededBy: "fact-2"
      })
    ).toThrow(/untracked overwrite/);
  });
});

describe("the as-of law", () => {
  const plan = planSupersession({ id: "held", envelope: HELD }, { id: "incoming", envelope: INCOMING });

  it("closes the held fact on BOTH axes, at two different instants", () => {
    // World time closes when the new rule began; belief time closes when we found out. Four days
    // apart. A single-clock model has to pick one and loses the other.
    expect(plan.heldEnvelope.validTo).toBe("2026-03-01T00:00:00.000Z");
    expect(plan.heldEnvelope.invalidatedAt).toBe("2026-03-05T00:00:00.000Z");
    expect(plan.heldEnvelope.validTo).not.toBe(plan.heldEnvelope.invalidatedAt);
    expect(plan.heldEnvelope.supersededBy).toBe("incoming");
    expect(plan.incomingEnvelope.supersedes).toBe("held");
  });

  it("the held fact is OUT of view now and BACK IN view as of January", () => {
    const now = currentAsOf("2026-07-28T00:00:00.000Z");
    expect(evaluateTemporalVisibility(plan.heldEnvelope, now)).toMatchObject({
      visible: false,
      reason: "no-longer-valid",
      supersededBy: "incoming"
    });
    expect(
      evaluateTemporalVisibility(plan.heldEnvelope, currentAsOf("2026-01-15T00:00:00.000Z"))
    ).toMatchObject({ visible: true, reason: "visible" });
  });

  it("SUPERSESSION is bounded on the valid axis; RETRACTION is hidden on the belief axis", () => {
    // The two meanings of `invalidatedAt`. Collapsing them (one `invalid_at` field, as Zep does)
    // makes every superseded fact unreachable by a valid-time replay, which is most of the value.
    const retracted = createBitemporalEnvelope({
      validFrom: "2025-11-01T00:00:00.000Z",
      recordedAt: "2025-11-03T00:00:00.000Z",
      invalidatedAt: "2026-03-05T00:00:00.000Z" // no successor: we simply stopped believing it
    });
    const now = currentAsOf("2026-07-28T00:00:00.000Z");
    expect(evaluateTemporalVisibility(retracted, now)).toMatchObject({
      visible: false,
      reason: "no-longer-believed"
    });
    // Superseded, same instant: withheld for a DIFFERENT reason, on a different axis.
    expect(evaluateTemporalVisibility(plan.heldEnvelope, now).reason).toBe("no-longer-valid");
    // And a retracted fact is still visible to an audit of a decision made BEFORE the retraction,
    // which is how you see what misled you.
    expect(evaluateTemporalVisibility(retracted, currentAsOf("2026-01-15T00:00:00.000Z")).visible).toBe(true);
  });

  it("a bound STATED AT WRITE TIME was always known", () => {
    const timeBoxed = createBitemporalEnvelope({
      validFrom: "2026-01-01T00:00:00.000Z",
      validTo: "2026-02-01T00:00:00.000Z",
      recordedAt: "2026-01-01T00:00:00.000Z"
    });
    expect(evaluateTemporalVisibility(timeBoxed, currentAsOf("2026-01-15T00:00:00.000Z")).visible).toBe(true);
    expect(evaluateTemporalVisibility(timeBoxed, currentAsOf("2026-03-01T00:00:00.000Z"))).toMatchObject({
      visible: false,
      reason: "no-longer-valid"
    });
  });

  it("the successor is not-yet-valid AND not-yet-known in January", () => {
    const january = currentAsOf("2026-01-15T00:00:00.000Z");
    expect(evaluateTemporalVisibility(plan.incomingEnvelope, january)).toMatchObject({
      visible: false,
      reason: "not-yet-known"
    });
  });

  it("separates the two axes: what was TRUE in March vs what we BELIEVED in March", () => {
    // 2026-03-03: the new rule was already in force in the WORLD, but we had not learned it.
    const worldMarch3 = { validTime: "2026-03-03T00:00:00.000Z", transactionTime: "2026-07-28T00:00:00.000Z" };
    const beliefMarch3 = { validTime: "2026-03-03T00:00:00.000Z", transactionTime: "2026-03-03T00:00:00.000Z" };

    // Knowing everything we know today, the successor held on March 3rd.
    expect(evaluateTemporalVisibility(plan.incomingEnvelope, worldMarch3).visible).toBe(true);
    expect(evaluateTemporalVisibility(plan.heldEnvelope, worldMarch3).visible).toBe(false);

    // But on March 3rd itself we still believed the OLD rule — which is why acting on it was
    // reasonable, and is the only thing that makes an audit of that decision fair. Note this is
    // the case that `knownValidTo` exists for: the held fact's validTo (March 1st) was not learned
    // until March 5th, so replaying March 3rd must not apply it.
    expect(evaluateTemporalVisibility(plan.incomingEnvelope, beliefMarch3)).toMatchObject({
      visible: false,
      reason: "not-yet-known"
    });
    expect(evaluateTemporalVisibility(plan.heldEnvelope, beliefMarch3).visible).toBe(true);
  });

  it("intervals are HALF-OPEN, so exactly one fact holds at the boundary instant", () => {
    // Evaluated with today's knowledge (transactionTime = now), which is the belief state in which
    // the boundary exists at all — the bound was not learned until March 5th.
    const boundary = { validTime: "2026-03-01T00:00:00.000Z", transactionTime: "2026-07-28T00:00:00.000Z" };
    expect(evaluateTemporalVisibility(plan.heldEnvelope, boundary).visible).toBe(false);
    expect(evaluateTemporalVisibility(plan.incomingEnvelope, boundary).visible).toBe(true);
  });

  it("in the MARCH 1st belief state neither bound was known, so the old rule still stood", () => {
    // Not a bug — the audit answer. On March 1st the new rule was already in force in the world and
    // nobody had told us; a store that answers this with today's knowledge is answering a different
    // question than the one an audit asks.
    const marchFirst = currentAsOf("2026-03-01T00:00:00.000Z");
    expect(evaluateTemporalVisibility(plan.heldEnvelope, marchFirst).visible).toBe(true);
    expect(evaluateTemporalVisibility(plan.incomingEnvelope, marchFirst)).toMatchObject({
      visible: false,
      reason: "not-yet-known"
    });
  });

  it("a chain of superseded facts PARTITIONS valid time — no gap, no overlap", () => {
    const third = createBitemporalEnvelope({
      validFrom: "2026-06-01T00:00:00.000Z",
      recordedAt: "2026-06-02T00:00:00.000Z"
    });
    const second = planSupersession(
      { id: "incoming", envelope: plan.incomingEnvelope },
      { id: "third", envelope: third }
    );
    expect(
      findValidTimeDiscontinuity([plan.heldEnvelope, second.heldEnvelope, second.incomingEnvelope])
    ).toBeUndefined();
  });

  it("detects a gap and an overlap in a chain rather than silently replaying through it", () => {
    const gapped: BitemporalEnvelope[] = [
      createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", validTo: "2026-02-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z", invalidatedAt: "2026-02-01T00:00:00.000Z" }),
      createBitemporalEnvelope({ validFrom: "2026-03-01T00:00:00.000Z", recordedAt: "2026-03-01T00:00:00.000Z" })
    ];
    expect(findValidTimeDiscontinuity(gapped)?.kind).toBe("gap");

    const overlapping: BitemporalEnvelope[] = [
      createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", validTo: "2026-04-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z", invalidatedAt: "2026-04-01T00:00:00.000Z" }),
      createBitemporalEnvelope({ validFrom: "2026-03-01T00:00:00.000Z", recordedAt: "2026-03-01T00:00:00.000Z" })
    ];
    expect(findValidTimeDiscontinuity(overlapping)?.kind).toBe("overlap");
  });

  it("an un-enveloped fact is visible at every instant and SAYS it is untimed", () => {
    expect(evaluateTemporalVisibility(undefined, currentAsOf("1999-01-01T00:00:00.000Z"))).toEqual({
      visible: true,
      reason: "untimed-visible",
      coverage: "untimed",
      contested: false
    });
  });

  it("transactionTime defaults to validTime", () => {
    const explicit = evaluateTemporalVisibility(plan.heldEnvelope, {
      validTime: "2026-01-15T00:00:00.000Z",
      transactionTime: "2026-01-15T00:00:00.000Z"
    });
    const implied = evaluateTemporalVisibility(plan.heldEnvelope, { validTime: "2026-01-15T00:00:00.000Z" });
    expect(implied).toEqual(explicit);
  });
});

describe("partition and chain walking", () => {
  const plan = planSupersession({ id: "held", envelope: HELD }, { id: "incoming", envelope: INCOMING });
  const items = [
    { id: "held", metadata: withBitemporalEnvelope(undefined, plan.heldEnvelope) },
    { id: "incoming", metadata: withBitemporalEnvelope(undefined, plan.incomingEnvelope) },
    { id: "untimed", metadata: { note: "written before the envelope existed" } }
  ];

  it("withholds rather than destroys: the superseded fact is still there, with its reason", () => {
    const now = partitionByTemporalVisibility(items, currentAsOf("2026-07-28T00:00:00.000Z"));
    expect(now.visible.map((entry) => entry.item.id).sort()).toEqual(["incoming", "untimed"]);
    expect(now.withheld).toHaveLength(1);
    expect(now.withheld[0]?.item.id).toBe("held");
    expect(now.withheld[0]?.visibility.reason).toBe("no-longer-valid");
    // The content is not gone — it is merely out of view. This is the assertion an overwriting
    // store cannot make.
    expect(items.find((item) => item.id === "held")).toBeDefined();
  });

  it("replays January: the OLD fact is in view and the NEW one is withheld", () => {
    const january = partitionByTemporalVisibility(items, currentAsOf("2026-01-15T00:00:00.000Z"));
    expect(january.visible.map((entry) => entry.item.id).sort()).toEqual(["held", "untimed"]);
    expect(january.withheld[0]?.item.id).toBe("incoming");
    expect(january.withheld[0]?.visibility.reason).toBe("not-yet-known");
  });

  it("follows the supersession chain forward to the fact in force", () => {
    expect(followSupersessionChain(items, "held")).toEqual({
      currentId: "incoming",
      chain: ["held", "incoming"]
    });
  });

  it("is cycle-safe: a corrupt forward pointer cannot hang a recall", () => {
    const cyclic = [
      { id: "a", metadata: { omegaTemporal: { ...plan.heldEnvelope, supersededBy: "b" } } },
      { id: "b", metadata: { omegaTemporal: { ...plan.heldEnvelope, supersededBy: "a" } } }
    ];
    expect(followSupersessionChain(cyclic, "a").chain).toEqual(["a", "b"]);
  });
});

describe("classification decides who may act", () => {
  it("clean succession from an equally trusted source is automatic", () => {
    expect(
      classifyTemporalRelationship(
        { id: "held", envelope: HELD, authority: "human" },
        { id: "incoming", envelope: INCOMING, authority: "human" }
      )
    ).toMatchObject({ conflictClass: "succession", requiredAuthority: "automatic" });
  });

  it("a WEAKER source cannot retire stronger knowledge on its own, however late its date", () => {
    expect(
      classifyTemporalRelationship(
        { id: "held", envelope: HELD, authority: "human" },
        { id: "incoming", envelope: INCOMING, authority: "unverified" }
      )
    ).toMatchObject({ conflictClass: "succession", requiredAuthority: "operator" });
  });

  it("overlapping validity is a conflict and always needs an operator", () => {
    const bounded = createBitemporalEnvelope({
      validFrom: "2025-11-01T00:00:00.000Z",
      validTo: "2026-06-01T00:00:00.000Z",
      recordedAt: "2025-11-03T00:00:00.000Z",
      invalidatedAt: "2026-06-01T00:00:00.000Z"
    });
    const relationship = classifyTemporalRelationship(
      { id: "held", envelope: bounded, authority: "human" },
      { id: "incoming", envelope: INCOMING, authority: "human" }
    );
    expect(relationship).toMatchObject({ conflictClass: "conflict", requiredAuthority: "operator" });
    expect(() => planSupersession({ id: "held", envelope: bounded }, { id: "incoming", envelope: INCOMING })).toThrow(
      /Refusing to plan a supersession for a conflict/
    );
  });

  it("a retroactive correction is an operator decision even from the most trusted source", () => {
    const earlier = createBitemporalEnvelope({
      validFrom: "2025-01-01T00:00:00.000Z",
      recordedAt: "2026-07-01T00:00:00.000Z"
    });
    expect(
      classifyTemporalRelationship(
        { id: "held", envelope: HELD, authority: "unverified" },
        { id: "incoming", envelope: earlier, authority: "human" }
      )
    ).toMatchObject({ conflictClass: "retroactive-correction", requiredAuthority: "operator" });
  });

  it("refuses to re-close an already-superseded fact", () => {
    const plan = planSupersession({ id: "held", envelope: HELD }, { id: "incoming", envelope: INCOMING });
    expect(() =>
      planSupersession({ id: "held", envelope: plan.heldEnvelope }, { id: "third", envelope: INCOMING })
    ).toThrow(/already superseded/);
  });
});

describe("createBitemporalEnvelope coverage guard", () => {
  it("refuses coverage values a reader would refuse, at creation instead of at the next read", () => {
    for (const coverage of ["untimed", "guessed"]) {
      let caught: unknown;
      try {
        createBitemporalEnvelope({
          validFrom: "2025-11-01T00:00:00.000Z",
          recordedAt: "2025-11-03T00:00:00.000Z",
          coverage: coverage as "asserted"
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MemoryTemporalError);
      expect((caught as MemoryTemporalError).code).toBe("MTEMP_INVALID_ENVELOPE");
    }
  });

  it("still accepts asserted, observed and the observed default", () => {
    for (const coverage of ["asserted", "observed", undefined] as const) {
      const envelope = createBitemporalEnvelope({
        validFrom: "2025-11-01T00:00:00.000Z",
        recordedAt: "2025-11-03T00:00:00.000Z",
        ...(coverage !== undefined ? { coverage } : {})
      });
      expect(readBitemporalEnvelope({ omegaTemporal: envelope as never })).toEqual(envelope);
    }
  });
});
