import { describe, expect, it } from "vitest";

import { assertPersistableMemoryRecord, searchMemoryRecords } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { createBitemporalEnvelope, withBitemporalEnvelope } from "./envelope.js";
import { evaluateTemporalVisibility } from "./visibility.js";
import { classifyTemporalRelationship, planSupersession } from "./supersede.js";

/**
 * A fact recorded with its end already stated (`validTo` known from the start), and a successor recorded a month
 * later. The held interval was CLOSED before the successor arrived, so superseding it must not re-open the bound for
 * the belief states in between, and must not move the bound to the successor's start (the
 * defect behind the bitemporal as-of known issue).
 */
const TIME_BOXED = createBitemporalEnvelope({
  validFrom: "2026-01-01T00:00:00.000Z",
  validTo: "2026-02-01T00:00:00.000Z",
  recordedAt: "2026-01-01T00:00:00.000Z"
});
const held = { id: "held", envelope: TIME_BOXED, authority: "human" as const };
const successor = (validFrom: string) => ({
  id: "next",
  envelope: createBitemporalEnvelope({ validFrom, recordedAt: "2026-03-01T00:00:00.000Z" }),
  authority: "human" as const
});
const asOf = (validTime: string, transactionTime: string) => ({ validTime, transactionTime });

describe("superseding a fact whose interval was already closed", () => {
  it("a successor that starts exactly at the stated end leaves the bound known from the held fact's recording", () => {
    const plan = planSupersession(held, successor("2026-02-01T00:00:00.000Z"));
    // Asked on 2026-02-15 (before the successor was recorded) about 2026-02-10: the bound was known since 2026-01-01.
    const between = asOf("2026-02-10T00:00:00.000Z", "2026-02-15T00:00:00.000Z");
    expect(evaluateTemporalVisibility(TIME_BOXED, between)).toMatchObject({ visible: false, reason: "no-longer-valid" });
    expect(evaluateTemporalVisibility(plan.heldEnvelope, between)).toMatchObject({ visible: false, reason: "no-longer-valid" });
    expect(plan.heldEnvelope.validTo).toBe("2026-02-01T00:00:00.000Z");
    expect(plan.heldEnvelope.supersededBy).toBe("next");
    expect(plan.incomingEnvelope.supersedes).toBe("held");
    // The bound has been known since the held fact was recorded (2026-01-01), before its own end: pin that instant.
    expect(plan.heldEnvelope.invalidatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(evaluateTemporalVisibility(plan.heldEnvelope, asOf("2026-02-10T00:00:00.000Z", "2026-01-15T00:00:00.000Z"))).toMatchObject({ visible: false, reason: "no-longer-valid" });
  });

  it("a successor that starts after a gap does not stretch the held interval into the gap", () => {
    const plan = planSupersession(held, successor("2026-02-15T00:00:00.000Z"));
    expect(plan.heldEnvelope.validTo).toBe("2026-02-01T00:00:00.000Z");
    // In the gap, after the successor was recorded, neither fact holds.
    const inGap = asOf("2026-02-10T00:00:00.000Z", "2026-04-01T00:00:00.000Z");
    expect(evaluateTemporalVisibility(plan.heldEnvelope, inGap)).toMatchObject({ visible: false, reason: "no-longer-valid" });
    expect(evaluateTemporalVisibility(plan.incomingEnvelope, inGap)).toMatchObject({ visible: false, reason: "not-yet-valid" });
    // And before the successor was recorded, the gap was already known.
    const gapBefore = asOf("2026-02-10T00:00:00.000Z", "2026-02-20T00:00:00.000Z");
    expect(evaluateTemporalVisibility(plan.heldEnvelope, gapBefore)).toMatchObject({ visible: false, reason: "no-longer-valid" });
  });

  it("the rationale does not say the held interval was still open", () => {
    for (const start of ["2026-02-01T00:00:00.000Z", "2026-02-15T00:00:00.000Z"]) {
      expect(classifyTemporalRelationship(held, successor(start)).rationale).not.toMatch(/still open/);
    }
  });

  it("an OPEN held interval is still closed at the successor's start, and bounded only from the successor's recording", () => {
    const open = { id: "held", envelope: createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z" }), authority: "human" as const };
    const plan = planSupersession(open, successor("2026-02-01T00:00:00.000Z"));
    expect(plan.heldEnvelope.validTo).toBe("2026-02-01T00:00:00.000Z");
    // Belief replay: before the successor was recorded, the interval was open on file.
    expect(evaluateTemporalVisibility(plan.heldEnvelope, asOf("2026-02-10T00:00:00.000Z", "2026-02-15T00:00:00.000Z")).visible).toBe(true);
    expect(evaluateTemporalVisibility(plan.heldEnvelope, asOf("2026-02-10T00:00:00.000Z", "2026-03-15T00:00:00.000Z"))).toMatchObject({ visible: false, reason: "no-longer-valid" });
  });

  it("a stated end is read from the held fact's OWN fields: an inherited invalidatedAt or validTo is not on file", () => {
    const inheritedLater = Object.assign(Object.create({ invalidatedAt: "2030-01-01T00:00:00.000Z" }), TIME_BOXED);
    const plan = planSupersession({ ...held, envelope: inheritedLater }, successor("2026-02-15T00:00:00.000Z"));
    expect(plan.heldEnvelope.invalidatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(evaluateTemporalVisibility(plan.heldEnvelope, asOf("2026-02-10T00:00:00.000Z", "2026-04-01T00:00:00.000Z"))).toMatchObject({ visible: false, reason: "no-longer-valid" });
    const openOwn = createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z" });
    const inheritedEnd = Object.assign(Object.create({ validTo: "2026-01-20T00:00:00.000Z" }), openOwn);
    const openPlan = planSupersession({ id: "held", envelope: inheritedEnd, authority: "human" }, successor("2026-02-01T00:00:00.000Z"));
    expect(openPlan.heldEnvelope.validTo).toBe("2026-02-01T00:00:00.000Z");
    expect(openPlan.heldEnvelope.invalidatedAt).toBe("2026-03-01T00:00:00.000Z");
  });

  it("a RETRACTED fact with a stated end keeps the instant its bound became known", () => {
    const retracted = createBitemporalEnvelope({
      validFrom: "2026-01-01T00:00:00.000Z",
      validTo: "2026-02-01T00:00:00.000Z",
      recordedAt: "2026-01-01T00:00:00.000Z",
      invalidatedAt: "2026-01-10T00:00:00.000Z"
    });
    const plan = planSupersession({ id: "held", envelope: retracted, authority: "human" }, successor("2026-02-15T00:00:00.000Z"));
    expect(plan.heldEnvelope.invalidatedAt).toBe("2026-01-10T00:00:00.000Z");
    expect(plan.heldEnvelope.validTo).toBe("2026-02-01T00:00:00.000Z");
  });

  it("through a record-store search: asked between the two recordings, the time-boxed fact is not returned (RL 1304)", () => {
    const plan = planSupersession(held, successor("2026-02-01T00:00:00.000Z"));
    const record = (id: string, content: string, envelope: typeof TIME_BOXED): MemoryRecord =>
      assertPersistableMemoryRecord({
        id, scope: "workspace", workspaceId: "acme", kind: "semantic", content, tags: ["promo"], importance: 0.9,
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
        metadata: withBitemporalEnvelope(undefined, envelope) as MemoryRecord["metadata"]
      });
    const corpus = [record("held", "The January promo code gives ten percent off.", plan.heldEnvelope), record("next", "The February promo code gives five percent off.", plan.incomingEnvelope)];
    const query = { text: "promo code percent off", scopes: ["workspace" as const], workspaceId: "acme", limit: 10 };
    const ids = (asOfQuery: { validTime: string; transactionTime: string }) => searchMemoryRecords([...corpus], { ...query, asOf: asOfQuery }).map((hit) => hit.record.id);
    // On 2026-02-15, before the successor was recorded, about 2026-02-10: the January promo had already ended.
    expect(ids({ validTime: "2026-02-10T00:00:00.000Z", transactionTime: "2026-02-15T00:00:00.000Z" })).not.toContain("held");
    // In January, the January promo is returned.
    expect(ids({ validTime: "2026-01-15T00:00:00.000Z", transactionTime: "2026-01-15T00:00:00.000Z" })).toContain("held");
  });

  it("G6-R7 planSupersession keeps each side's validFromPrecision", () => {
    // Stored literally: at BASE create drops the proposed field, so the held block is read as the store keeps it.
    const coarseHeld = {
      id: "coarse-held",
      envelope: {
        protocol: "omega-memory-temporal/v1", validFrom: "2026-01-01T00:00:00.000Z", validFromPrecision: "month",
        recordedAt: "2026-01-20T00:00:00.000Z", coverage: "asserted"
      } as typeof TIME_BOXED,
      authority: "human" as const
    };
    const plan = planSupersession(coarseHeld, successor("2026-03-01T00:00:00.000Z"));
    expect((plan.heldEnvelope as { validFromPrecision?: unknown }).validFromPrecision).toBe("month");
    expect(plan.heldEnvelope.validFrom).toBe("2026-01-01T00:00:00.000Z");
    expect(Object.hasOwn(plan.incomingEnvelope, "validFromPrecision")).toBe(false);
  });
});
