import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore, searchMemoryRecords } from "./stores/memory.js";
import { createBitemporalEnvelope, MemoryTemporalError, withBitemporalEnvelope } from "./temporal/index.js";
import type { JsonObject, MemoryRecord } from "./types.js";

const NOW = "2026-11-16T12:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const MODES = ["exact", "keyword", "hybrid"] as const;

function daysBeforeNow(days: number): string {
  return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
}

function envelope(days: number) {
  return createBitemporalEnvelope({
    validFrom: daysBeforeNow(days),
    recordedAt: NOW,
    coverage: "asserted"
  });
}

async function makeRecord(id: string, metadata: JsonObject = {}, updatedAt = NOW): Promise<MemoryRecord> {
  const store = new InMemoryMemoryStore();
  const written = await store.put({
    scope: "user",
    ownerId: "recency-user",
    content: "The user's manager is Morgan.",
    tags: [],
    importance: 0.5
  } as never);
  // Attach metadata after ingestion so deliberately malformed/untimed envelopes exercise
  // the ranker, not write-time codec validation. Pin both timestamps without mocking clocks.
  return { ...written, id, createdAt: updatedAt, updatedAt, metadata };
}

async function sameIngestRecords(): Promise<MemoryRecord[]> {
  return [
    await makeRecord("OLD", withBitemporalEnvelope(undefined, envelope(400))),
    await makeRecord("NEW", withBitemporalEnvelope(undefined, envelope(1)))
  ];
}

function search(records: MemoryRecord[], mode: typeof MODES[number], recencyFromValidTime?: boolean) {
  // A separate object keeps the RED query type-compatible before the optional field is added.
  const retrieval = {
    mode,
    includeDiagnostics: true,
    ...(recencyFromValidTime === undefined ? {} : { recencyFromValidTime })
  };
  return searchMemoryRecords(records, {
    text: "manager",
    scopes: ["user"],
    ownerId: "recency-user",
    limit: 10,
    now: NOW,
    retrieval
  });
}

function recencies(results: ReturnType<typeof searchMemoryRecords>): number[] {
  return results.map((result) => {
    const value = result.signals?.recency;
    expect(typeof value).toBe("number");
    if (typeof value !== "number") {
      throw new Error("Expected a numeric recency diagnostic from the ranker.");
    }
    return value;
  });
}

// Search already fails closed on an envelope it cannot admit (untimed coverage, unparseable
// validFrom): admission validates the envelope before any scoring. The opt-in must not change
// that, in either direction: same error with the option off, on, or omitted.
function expectSameFailClosedAdmission(record: MemoryRecord): void {
  for (const mode of MODES) {
    for (const option of [undefined, false, true] as const) {
      expect(() => search([record], mode, option)).toThrow(MemoryTemporalError);
    }
  }
}

function expectUpdatedAtFallback(record: MemoryRecord): void {
  for (const mode of MODES) {
    const disabled = search([record], mode, false);
    expect(() => search([record], mode, true)).not.toThrow();
    const enabled = search([record], mode, true);
    expect(enabled).toHaveLength(1);
    expect(enabled).toEqual(disabled);
    expect(recencies(enabled)).toEqual(recencies(disabled));
    expect(recencies(enabled)[0]).toBeCloseTo(1 - 10 / 30, 12);
    // A following omitted-option call must not inherit the enabled pass's module flag.
    expect(search([record], mode)).toEqual(disabled);
  }
}

describe("opt-in recency from valid time", () => {
  it("R1: newer valid time outranks an older fact ingested at the same instant", async () => {
    const records = await sameIngestRecords();
    expect(records.map((record) => record.updatedAt)).toEqual([NOW, NOW]);
    for (const mode of MODES) {
      const baseline = search(records, mode);
      const enabled = search(records, mode, true);
      expect(enabled.map((result) => result.record.id)).toEqual(["NEW", "OLD"]);
      const terms = recencies(enabled);
      expect(terms[0]).toBeGreaterThan(terms[1]!);
      expect(terms[0]).toBeCloseTo(1 - 1 / 30, 12);
      expect(terms[1]).toBe(0.1);
      expect(search(records, mode)).toEqual(baseline);
      expect(search(records, mode, false)).toEqual(baseline);
    }
  });

  it("R2: omitted option keeps equal ingest-time recency and the same tie order", async () => {
    const records = await sameIngestRecords();
    for (const mode of MODES) {
      const omitted = search(records, mode);
      // Re-pinned: the two records are equal on score, content and tags, and their envelopes are observed, not asserted, so
      // only the id is left to order them. Insertion order no longer decides a tie.
      expect(omitted.map((result) => result.record.id)).toEqual(["NEW", "OLD"]);
      expect(recencies(omitted)).toEqual([1, 1]);
      expect(omitted[0]?.score).toBe(omitted[1]?.score);
      expect(search(records, mode, false)).toEqual(omitted);
      expect(search(records, mode)).toEqual(omitted);
    }
  });

  it("R3: untimed coverage is refused at admission exactly as without the option", async () => {
    // The codec deliberately refuses stored untimed coverage; inject the raw metadata
    // rather than asking createBitemporalEnvelope to manufacture an invalid envelope.
    const record = await makeRecord("UNTIMED", {
      omegaTemporal: { ...envelope(400), coverage: "untimed" }
    }, daysBeforeNow(10));
    expectSameFailClosedAdmission(record);
  });

  it("R4: missing envelope falls back to updatedAt", async () => {
    const record = await makeRecord("MISSING", {}, daysBeforeNow(10));
    expectUpdatedAtFallback(record);
  });

  it("R5: malformed envelope is refused at admission exactly as without the option", async () => {
    const record = await makeRecord("MALFORMED", {
      omegaTemporal: { ...envelope(400), validFrom: "not-a-date" }
    }, daysBeforeNow(10));
    expectSameFailClosedAdmission(record);
  });
});

describe("opt-in recency from valid time: option read hardening (RED2; the clock-restore fix is structural: every pass reassigns the reference at entry, so a leak is only observable inside a nested pass)", () => {
  it("R6: an accessor option never inherits Object.prototype.value", async () => {
    const records = await sameIngestRecords();
    // Build every baseline and accessor BEFORE polluting the prototype: a descriptor literal would
    // itself inherit the polluted `value` and make defineProperty throw.
    const prepared = MODES.map((mode) => {
      const baseline = search(records, mode);
      const retrieval = { mode, includeDiagnostics: true };
      Object.defineProperty(retrieval, "recencyFromValidTime", { get: () => false, enumerable: true });
      return { baseline, retrieval };
    });
    const proto = Object.prototype as Record<string, unknown>;
    const hadValue = Object.hasOwn(proto, "value");
    const previous = proto.value;
    proto.value = true;
    let observed: Array<{ ids: string[]; recency: number[] }> = [];
    try {
      observed = prepared.map(({ retrieval }) => {
        const results = searchMemoryRecords(records, {
          text: "manager", scopes: ["user"], ownerId: "recency-user", limit: 10, now: NOW, retrieval
        } as never);
        return { ids: results.map((result) => result.record.id), recency: results.map((result) => result.signals?.recency as number) };
      });
    } finally {
      if (hadValue) proto.value = previous; else delete proto.value;
    }
    prepared.forEach(({ baseline }, index) => {
      expect(observed[index]?.ids).toEqual(baseline.map((result) => result.record.id));
      expect(observed[index]?.recency).toEqual(recencies(baseline));
    });
  });

});
