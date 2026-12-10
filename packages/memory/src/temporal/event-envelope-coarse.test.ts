import { describe, expect, it } from "vitest";

import { MemoryTemporalError } from "./types.js";
import { createBitemporalEnvelope, readBitemporalEnvelope } from "./envelope.js";
import { proposeEventTimeEnvelope } from "./event-envelope.js";
import type { BitemporalEnvelope } from "./types.js";
import type { BitemporalEnvelopeInput } from "./envelope.js";
import type { JsonObject } from "../types.js";

// Local cast types: the third argument and the precision field are proposed, so tests fail by assertion, not typing.
type CoarseOptions = { readonly coarse?: unknown };
type Propose = (text: string, recordedAt: string, options?: CoarseOptions) => BitemporalEnvelope | undefined;
type PrecisionInput = BitemporalEnvelopeInput & { readonly validFromPrecision?: unknown };
type PrecisionEnvelope = BitemporalEnvelope & { readonly validFromPrecision?: unknown };
const propose = proposeEventTimeEnvelope as Propose;
const create = createBitemporalEnvelope as (input: PrecisionInput) => PrecisionEnvelope;
const read = readBitemporalEnvelope as (metadata?: JsonObject) => PrecisionEnvelope | undefined;

const RECORDED_AT = "2026-03-02T12:34:56.000Z";
const PROTOCOL = "omega-memory-temporal/v1";

function errorCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof MemoryTemporalError ? error.code : `not a MemoryTemporalError: ${String(error)}`;
  }
  return undefined;
}

describe("G6 month and year event-time envelopes (opt-in)", () => {
  it("G6-R1 coarse proposes a month-start envelope for last month", () => {
    expect(propose("I moved last month.", RECORDED_AT, { coarse: true })).toEqual({
      protocol: PROTOCOL,
      validFrom: "2026-02-01T00:00:00.000Z",
      validFromPrecision: "month",
      recordedAt: RECORDED_AT,
      coverage: "asserted"
    });
  });

  it("G6-R2 coarse proposes a year-start envelope for two years ago", () => {
    const envelope = propose("I moved two years ago.", RECORDED_AT, { coarse: true });
    expect(envelope?.validFrom).toBe("2024-01-01T00:00:00.000Z");
    expect((envelope as PrecisionEnvelope | undefined)?.validFromPrecision).toBe("year");
  });

  it("G6-R3 coarse proposes a month start across a year boundary for three months ago", () => {
    const envelope = propose("I moved three months ago.", RECORDED_AT, { coarse: true });
    expect(envelope?.validFrom).toBe("2025-12-01T00:00:00.000Z");
    expect((envelope as PrecisionEnvelope | undefined)?.validFromPrecision).toBe("month");
  });

  it("G6-R4 read keeps validFromPrecision from stored metadata", () => {
    const metadata = {
      omegaTemporal: {
        protocol: PROTOCOL,
        validFrom: "2026-02-01T00:00:00.000Z",
        validFromPrecision: "month",
        recordedAt: RECORDED_AT,
        coverage: "asserted"
      }
    } as JsonObject;
    expect(read(metadata)?.validFromPrecision).toBe("month");
  });

  it("G6-R5 create refuses an unknown validFromPrecision", () => {
    expect(errorCode(() => create({
      validFrom: "2026-02-01T00:00:00.000Z",
      validFromPrecision: "week",
      recordedAt: RECORDED_AT,
      coverage: "asserted"
    }))).toBe("MTEMP_INVALID_ENVELOPE");
  });

  it("G6-R6 create refuses a precision whose validFrom is not the period start", () => {
    expect(errorCode(() => create({
      validFrom: "2026-02-10T00:00:00.000Z",
      validFromPrecision: "month",
      recordedAt: RECORDED_AT
    }))).toBe("MTEMP_INVALID_ENVELOPE");
  });

  it("G6-G1 two-argument call still abstains on last month and last year", () => {
    expect(proposeEventTimeEnvelope("I moved last month.", RECORDED_AT)).toBeUndefined();
    expect(proposeEventTimeEnvelope("I moved last year.", RECORDED_AT)).toBeUndefined();
  });

  it("G6-G2 coarse still abstains on last week, next month, for two years now, two coarse phrases, coarse mixed with a day, and before last year", () => {
    for (const text of [
      "I moved last week.",
      "I move next month.",
      "I have lived here for two years now.",
      "I moved last month and sold the car last year.",
      "I moved last month and unpacked yesterday.",
      "I moved before last year."
    ]) {
      expect(propose(text, RECORDED_AT, { coarse: true }), text).toBeUndefined();
    }
    // A future period stays refused when the written date's offset puts the instant in the next month or year.
    expect(propose("I move next month.", "2026-02-28T23:30:00-05:00", { coarse: true })).toBeUndefined();
    expect(propose("I move next year.", "2026-12-31T20:00:00-05:00", { coarse: true })).toBeUndefined();
  });

  it("G6-G3 coarse leaves the day envelope byte-identical", () => {
    const envelope = propose("I moved yesterday.", RECORDED_AT, { coarse: true });
    expect(envelope).toEqual({
      protocol: PROTOCOL,
      validFrom: "2026-03-01T00:00:00.000Z",
      recordedAt: RECORDED_AT,
      coverage: "asserted"
    });
    expect(Object.hasOwn(envelope ?? {}, "validFromPrecision")).toBe(false);
  });

  it("G6-G4 an inherited or non-true coarse flag stays off", () => {
    for (const options of [Object.create({ coarse: true }) as CoarseOptions, { coarse: "true" }, { coarse: 1 }]) {
      expect(propose("I moved last month.", RECORDED_AT, options)).toBeUndefined();
    }
    const getter = Object.defineProperty({}, "coarse", { get: () => true, enumerable: true }) as CoarseOptions;
    expect(propose("I moved last month.", RECORDED_AT, getter)).toBeUndefined();
    // A revoked Proxy does not make the proposer throw.
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => propose("I moved last month.", RECORDED_AT, proxy)).not.toThrow();
    expect(propose("I moved last month.", RECORDED_AT, proxy)).toBeUndefined();
    // A polluted Object.prototype trap cannot report `coarse` on a transparent Proxy.
    const polluted = Object.getOwnPropertyDescriptor(Object.prototype, "getOwnPropertyDescriptor");
    Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", {
      configurable: true, writable: true,
      value: (target: object, key: PropertyKey) => key === "coarse"
        ? { value: true, writable: true, enumerable: true, configurable: true }
        : Reflect.getOwnPropertyDescriptor(target, key)
    });
    try {
      expect(propose("I moved last month.", RECORDED_AT, new Proxy({}, {}) as CoarseOptions)).toBeUndefined();
    } finally {
      if (polluted === undefined) delete (Object.prototype as { getOwnPropertyDescriptor?: unknown }).getOwnPropertyDescriptor;
      else Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", polluted);
    }
  });

  it("G6-G7 read drops an invalid validFromPrecision without throwing", () => {
    const stored = (validFrom: string, validFromPrecision: string) => ({
      omegaTemporal: { protocol: PROTOCOL, validFrom, validFromPrecision, recordedAt: RECORDED_AT, coverage: "asserted" }
    }) as JsonObject;
    for (const metadata of [
      stored("2026-02-01T00:00:00.000Z", "week"),
      stored("2026-02-10T00:00:00.000Z", "month"),
      stored("2026-02-01T00:00:00.000Z", "year")
    ]) {
      const envelope = read(metadata);
      expect(envelope).toBeDefined();
      expect(Object.hasOwn(envelope!, "validFromPrecision")).toBe(false);
    }
  });
});
