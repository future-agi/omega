import { afterEach, describe, expect, it, vi } from "vitest";

import { renderContextPack, type ContextPack } from "../stores/memory.js";
import type { JsonObject } from "../types.js";
import type { MemoryRecord } from "../types.js";
import { createBitemporalEnvelope, readBitemporalEnvelope, withBitemporalEnvelope, type BitemporalEnvelopeInput } from "./envelope.js";
import { proposeEventTimeEnvelope } from "./event-envelope.js";
import { classifyTemporalRelationship } from "./supersede.js";
import type { BitemporalEnvelope } from "./types.js";

// g6fix: follow-ups from lens #5926 of b5d5c78b. Every case is coarse-only or reads a stored precision.
const create = createBitemporalEnvelope as (input: BitemporalEnvelopeInput & { readonly validFromPrecision?: unknown }) => BitemporalEnvelope;
const PROTOCOL = "omega-memory-temporal/v1";

afterEach(() => {
  Reflect.deleteProperty(Object.prototype, "validFromPrecision");
});

describe("g6fix: the future-period guard uses the written date for every accepted stamp form", () => {
  it("FUTURE_PERIOD_SPACE_ISO: 'next month' written on 28 Feb at -05:00 with a space separator abstains", () => {
    expect(proposeEventTimeEnvelope("I move next month.", "2026-02-28 23:30:00-05:00", { coarse: true })).toBeUndefined();
  });

  it("FUTURE_PERIOD_SLASHED: 'next month' written as a slashed stamp late on the last day abstains on a host west of UTC", () => {
    // A slashed stamp has no offset, so Date.parse reads it in the host's zone. Simulate a -05:00 host for this one
    // stamp: its instant is already 1 March UTC while its written date is 28 February.
    const parse = Date.parse.bind(Date);
    const spy = vi.spyOn(Date, "parse").mockImplementation((value: string) =>
      value === "2026/02/28 23:30" ? parse("2026-03-01T04:30:00.000Z") : parse(value));
    try {
      expect(proposeEventTimeEnvelope("I move next month.", "2026/02/28 23:30", { coarse: true })).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("PAST_PERIOD_SPACE_ISO: 'last month' with a space-ISO stamp still proposes the month start", () => {
    expect(proposeEventTimeEnvelope("I moved last month.", "2026-03-02 12:00:00", { coarse: true })?.validFrom).toBe("2026-02-01T00:00:00.000Z");
  });
});

describe("g6fix: a coarse start never yields an automatic succession inside its period", () => {
  const side = (id: string, validFrom: string, precision?: "month" | "year") => ({
    id, authority: "human" as const,
    envelope: create({ validFrom, recordedAt: "2026-04-01T00:00:00.000Z", ...(precision === undefined ? {} : { validFromPrecision: precision }) })
  });

  it("COARSE_HELD_PRECISE_INSIDE: held 'March' (month) + incoming 10 March needs an operator", () => {
    const relationship = classifyTemporalRelationship(side("held", "2026-03-01T00:00:00.000Z", "month"), side("next", "2026-03-10T00:00:00.000Z"));
    expect(relationship.requiredAuthority).toBe("operator");
    expect(relationship.conflictClass).not.toBe("succession");
  });

  it("COARSE_HELD_YEAR_INSIDE: held '2025' (year) + incoming 2025-07-01 (month) needs an operator", () => {
    const relationship = classifyTemporalRelationship(side("held", "2025-01-01T00:00:00.000Z", "year"), side("next", "2025-07-01T00:00:00.000Z", "month"));
    expect(relationship.requiredAuthority).toBe("operator");
  });

  it("COARSE_HELD_AFTER_PERIOD: held 'March' + incoming 2 April stays an automatic succession", () => {
    const relationship = classifyTemporalRelationship(side("held", "2026-03-01T00:00:00.000Z", "month"), side("next", "2026-04-02T00:00:00.000Z"));
    expect(relationship).toMatchObject({ conflictClass: "succession", requiredAuthority: "automatic" });
  });

  it("PRECISE_UNCHANGED: precise held 1 March + incoming 10 March stays an automatic succession", () => {
    const relationship = classifyTemporalRelationship(side("held", "2026-03-01T00:00:00.000Z"), side("next", "2026-03-10T00:00:00.000Z"));
    expect(relationship).toMatchObject({ conflictClass: "succession", requiredAuthority: "automatic" });
  });
});

describe("g6fix: own-data reads", () => {
  it("POLLUTED_PROTOTYPE_DAY_ENVELOPE: a stored day envelope reads without throwing when Object.prototype has validFromPrecision", () => {
    const metadata: JsonObject = { omegaTemporal: { protocol: PROTOCOL, validFrom: "2026-03-01T09:00:00.000Z", recordedAt: "2026-03-02T00:00:00.000Z", coverage: "asserted" } };
    Object.defineProperty(Object.prototype, "validFromPrecision", { value: "week", configurable: true, writable: true });
    const envelope = readBitemporalEnvelope(metadata);
    expect(envelope?.validFrom).toBe("2026-03-01T09:00:00.000Z");
    expect(Object.hasOwn(envelope!, "validFromPrecision")).toBe(false);
  });

  it("THROWING_PROXY_OPTIONS: a throwing Proxy options object still dates 'Yesterday' (coarse read falls back to off)", () => {
    const options = new Proxy({}, {
      has() { throw new Error("trap"); }, get() { throw new Error("trap"); },
      getOwnPropertyDescriptor() { throw new Error("trap"); }, ownKeys() { throw new Error("trap"); }
    }) as { readonly coarse?: boolean };
    expect(proposeEventTimeEnvelope("Yesterday I moved.", "2026-03-02T12:00:00.000Z", options)?.validFrom).toBe("2026-03-01T00:00:00.000Z");
  });

  it("REVOKED_PROXY_OPTIONS: a revoked Proxy options object still dates 'Yesterday'", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(proposeEventTimeEnvelope("Yesterday I moved.", "2026-03-02T12:00:00.000Z", proxy as { readonly coarse?: boolean })?.validFrom).toBe("2026-03-01T00:00:00.000Z");
  });
});

describe("g6fix: a coarse envelope renders its period, without a [dates] note", () => {
  const record = (content: string, envelope: BitemporalEnvelope): MemoryRecord => ({
    id: "mem_1", scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5,
    createdAt: "2026-03-02T09:00:00.000Z", updatedAt: "2026-03-02T09:00:00.000Z", metadata: withBitemporalEnvelope(undefined, envelope)
  } as MemoryRecord);
  const pack = (records: readonly MemoryRecord[], evidence = false): ContextPack => ({
    query: "q", blocks: [], omitted: 0, tokenBudget: 1000, totalEstimatedTokens: 10, generatedAt: "2026-03-02T09:00:00.000Z", version: { id: "v1" },
    entries: records.map((r, i) => ({ citation: `m${i + 1}`, record: r, score: 1, estimatedTokens: 10, reason: "test" })),
    ...(evidence ? { answerFromRecalledEvidence: true } : {})
  }) as unknown as ContextPack;
  const month = create({ validFrom: "2026-02-01T00:00:00.000Z", validFromPrecision: "month", recordedAt: "2026-03-02T09:00:00.000Z", coverage: "asserted" });
  const year = create({ validFrom: "2024-01-01T00:00:00.000Z", validFromPrecision: "year", recordedAt: "2026-03-02T09:00:00.000Z", coverage: "asserted" });

  it("COARSE_RENDER_LEGACY: happened= shows YYYY-MM or YYYY and no [dates] note", () => {
    const text = renderContextPack(pack([record("Last month I moved to Lisbon.", month)]));
    expect(text).toContain(" happened=2026-02 ");
    expect(text).not.toContain('[dates: "');
    expect(renderContextPack(pack([record("Two years ago I moved.", year)]))).toContain(" happened=2024 ");
  });

  it("COARSE_RENDER_EVIDENCE: valid-from= shows the period and no [dates] note", () => {
    const text = renderContextPack(pack([record("Last month I moved to Lisbon.", month)], true));
    expect(text).toContain("valid-from=2026-02 ");
    expect(text).not.toContain('[dates: "');
  });

  it("COARSE_RENDER_OFFSET: a month start stored with an offset renders its UTC period", () => {
    const offset = create({ validFrom: "2024-04-30T20:00:00-04:00", validFromPrecision: "month", recordedAt: "2026-03-02T09:00:00.000Z", coverage: "asserted" });
    expect(renderContextPack(pack([record("Last month I moved.", offset)]))).toContain(" happened=2024-05 ");
  });

  it("PRECISE_RENDER_UNCHANGED: a day envelope still renders its instant and its [dates] note", () => {
    const day = createBitemporalEnvelope({ validFrom: "2026-03-01T00:00:00.000Z", recordedAt: "2026-03-02T09:00:00.000Z", coverage: "asserted" });
    const text = renderContextPack(pack([record("Yesterday I moved.", day)]));
    expect(text).toContain("happened=2026-03-01T00:00:00.000Z");
    expect(text).toContain('[dates: "');
  });
});
