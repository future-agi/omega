import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemoryDocument, type MemoryIngestOptions } from "../ingest/pipeline.js";
import type { MemoryDocument } from "../ingest/types.js";
import { readBitemporalEnvelope } from "./envelope.js";
import { proposeEventTimeEnvelope } from "./event-envelope.js";
import type { BitemporalEnvelope } from "./types.js";

// g6b: named months and explicit years under the existing coarse opt-in. Every positive case is coarse-only.
type PrecisionEnvelope = BitemporalEnvelope & { readonly validFromPrecision?: unknown };
const propose = proposeEventTimeEnvelope as (text: string, recordedAt: string, options?: { readonly coarse?: unknown }) => PrecisionEnvelope | undefined;
const on = (text: string, recordedAt: string) => propose(text, recordedAt, { coarse: true });

const PROTOCOL = "omega-memory-temporal/v1";
const WRITTEN_MAY = "2026-05-10T12:00:00.000Z";
const WRITTEN_MARCH = "2026-03-10T12:00:00.000Z";

function period(validFrom: string, precision: "month" | "year", recordedAt: string): PrecisionEnvelope {
  return { protocol: PROTOCOL, validFrom, validFromPrecision: precision, recordedAt: new Date(Date.parse(recordedAt)).toISOString(), coverage: "asserted" };
}

describe("g6b: a named month with an explicit year dates the month", () => {
  it("NAMED_MONTH_YEAR: 'March 2023', 'in March 2023' and 'March of 2023' give the 2023-03 month start", () => {
    for (const text of ["We moved there March 2023.", "We moved there in March 2023.", "We moved there in March of 2023.", "we moved there in march 2023."]) {
      expect(on(text, WRITTEN_MAY), text).toEqual(period("2023-03-01T00:00:00.000Z", "month", WRITTEN_MAY));
    }
  });

  it("NAMED_MONTH_YEAR_WORD_MONTHS: 'May 2023' and 'August 2023' date even though the names are also words", () => {
    expect(on("I started the job in May 2023.", WRITTEN_MAY)?.validFrom).toBe("2023-05-01T00:00:00.000Z");
    expect(on("I started the job August 2023.", WRITTEN_MAY)?.validFrom).toBe("2023-08-01T00:00:00.000Z");
  });
});

describe("g6b: an explicit year dates the year", () => {
  it("EXPLICIT_YEAR: 'in 2023', 'during 2023' and 'back in 2023' give the 2023 year start", () => {
    for (const text of ["We moved there in 2023.", "We lived there during 2023.", "We moved there back in 2023."]) {
      expect(on(text, WRITTEN_MAY), text).toEqual(period("2023-01-01T00:00:00.000Z", "year", WRITTEN_MAY));
    }
  });

  it("EXPLICIT_YEAR_RANGE: a year below 1000 abstains", () => {
    expect(on("They built it in 0999.", WRITTEN_MAY)).toBeUndefined();
  });

  it("EXPLICIT_YEAR_NOT_A_QUANTITY: 'in 1500 milliseconds' is not a year", () => {
    for (const text of ["It finished in 1500 milliseconds.", "It finished in 1500 ms.", "It sold in 1500 units."]) {
      expect(on(text, WRITTEN_MAY), text).toBeUndefined();
    }
  });
});

describe("g6b: 'last <Month>' counts back from the written month", () => {
  it("LAST_MONTH_NAME_SAME_YEAR: written 2026-05-10, 'last March' is 2026-03", () => {
    expect(on("We moved there last March.", WRITTEN_MAY)).toEqual(period("2026-03-01T00:00:00.000Z", "month", WRITTEN_MAY));
  });

  it("LAST_MONTH_NAME_PREVIOUS_YEAR: written 2026-03-10, 'last March' is 2025-03", () => {
    expect(on("We moved there last March.", WRITTEN_MARCH)?.validFrom).toBe("2025-03-01T00:00:00.000Z");
  });

  it("THIS_PAST_MONTH_NAME: 'this past March' counts like 'last March'", () => {
    expect(on("We moved there this past March.", WRITTEN_MAY)?.validFrom).toBe("2026-03-01T00:00:00.000Z");
    expect(on("We moved there this past March.", WRITTEN_MARCH)?.validFrom).toBe("2025-03-01T00:00:00.000Z");
  });

  it("LAST_WORD_MONTH: 'last May' written in May is the previous year's May", () => {
    expect(on("We met last May.", WRITTEN_MAY)?.validFrom).toBe("2025-05-01T00:00:00.000Z");
    expect(on("We met last June.", WRITTEN_MAY)?.validFrom).toBe("2025-06-01T00:00:00.000Z");
  });

  it("LAST_MONTH_NAME_WRITTEN_DATE_POSITIVE_OFFSET: written 1 April at +02:00 (31 March UTC) counts from April", () => {
    expect(on("We moved there last March.", "2026-04-01T00:30:00+02:00")?.validFrom).toBe("2026-03-01T00:00:00.000Z");
  });

  it("LAST_MONTH_NAME_WRITTEN_DATE_NEGATIVE_OFFSET: written 31 March at -05:00 (1 April UTC) counts from March", () => {
    expect(on("We moved there last March.", "2026-03-31T23:30:00-05:00")?.validFrom).toBe("2025-03-01T00:00:00.000Z");
  });

  it("LAST_MONTH_NAME_SPACE_ISO_AND_LOCOMO: space-ISO and LoCoMo stamps count from their written month", () => {
    expect(on("We moved there last March.", "2026-03-31 23:30:00-05:00")?.validFrom).toBe("2025-03-01T00:00:00.000Z");
    const parse = Date.parse.bind(Date);
    const spy = vi.spyOn(Date, "parse").mockImplementation((value: string) =>
      value === "11:30 pm on 31 March, 2026" ? parse("2026-04-01T04:30:00.000Z") : parse(value));
    try {
      expect(on("We moved there last March.", "11:30 pm on 31 March, 2026")?.validFrom).toBe("2025-03-01T00:00:00.000Z");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("g6b: abstentions", () => {
  it("BARE_OR_IN_MONTH_ABSTAINS: 'in March' and a bare month without a year or 'last' abstain", () => {
    for (const text of ["We moved there in March.", "We moved there March.", "We met in May.", "We met in October."]) {
      expect(on(text, WRITTEN_MAY), text).toBeUndefined();
    }
  });

  it("WORD_MONTHS_ARE_NOT_DATES: 'May I…' and 'march to…' never date", () => {
    for (const text of ["May I join you?", "They march to the hall.", "May I ask about March?", "We will march on."]) {
      expect(on(text, WRITTEN_MAY), text).toBeUndefined();
    }
  });

  it("FUTURE_NAMED_PERIODS_ABSTAIN: 'next March', a later month and a later year are refused", () => {
    for (const text of ["We move there next March.", "We move there in December 2026.", "We move there in 2027.", "We move there next March 2027."]) {
      expect(on(text, WRITTEN_MAY), text).toBeUndefined();
    }
  });

  it("SEASONS_ABSTAIN: 'spring 2023', 'in spring 2023', 'summer of 2023' and 'last summer' abstain", () => {
    for (const text of ["We moved there spring 2023.", "We moved there in spring 2023.", "We moved there in the summer of 2023.", "We moved there last summer."]) {
      expect(on(text, WRITTEN_MAY), text).toBeUndefined();
    }
  });

  it("MODIFIED_NAMED_PERIODS_ABSTAIN: before, since, until, around and after keep the existing modifier guard", () => {
    for (const text of ["We moved before March 2023.", "We have lived there since 2023.", "We lived there until 2023.",
      "We moved around March 2023.", "We moved after last March."]) {
      expect(on(text, WRITTEN_MAY), text).toBeUndefined();
    }
  });

  it("TWO_NAMED_PERIODS_ABSTAIN: two different named periods abstain", () => {
    expect(on("We moved in 2022 and sold the car in 2023.", WRITTEN_MAY)).toBeUndefined();
    expect(on("We moved last March and sold the car in May 2023.", WRITTEN_MAY)).toBeUndefined();
  });

  it("DAY_PATH_UNCHANGED: a sentence the resolver already dates keeps its 1beef290 result under the opt-in", () => {
    expect(on("Yesterday I moved.", WRITTEN_MAY)).toEqual(propose("Yesterday I moved.", WRITTEN_MAY));
    expect(on("I moved last month.", WRITTEN_MAY)?.validFrom).toBe("2026-04-01T00:00:00.000Z");
  });
});

describe("g6b: OFF is unchanged", () => {
  it("OFF_NAMED_PERIODS_ABSTAIN: with the opt-in absent, false, a string or inherited, no named period dates", () => {
    const options: readonly (object | undefined)[] = [undefined, { coarse: false }, { coarse: "true" }, Object.create({ coarse: true }) as object];
    for (const text of ["We moved there in March 2023.", "We moved there in 2023.", "We moved there last March.", "We moved there this past March."]) {
      for (const option of options) {
        expect(propose(text, WRITTEN_MAY, option as { coarse?: unknown } | undefined), text).toBeUndefined();
      }
    }
  });
});

describe("g6b: ingest", () => {
  const NOW = "2026-03-03T12:34:56.000Z";
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function ingest(extra: Partial<MemoryIngestOptions> & { readonly autoEventTimeCoarse?: unknown } = {}) {
    const store = new InMemoryMemoryStore();
    const doc: MemoryDocument = {
      id: "g6b-document", text: "We moved there last March.", format: "prose",
      binding: { scope: "workspace", workspaceId: "g6b-workspace" },
      provenance: { sourceUri: "synthetic://g6b", channel: "paste", actor: "synthetic-author" }
    };
    await ingestMemoryDocument(doc, { store, ...extra } as MemoryIngestOptions);
    const [stored] = await store.list("workspace");
    return stored!;
  }

  it("INGEST_LAST_MONTH_NAME: 'We moved there last March.' gets a month envelope only with autoEventTimeCoarse", async () => {
    const coarse = readBitemporalEnvelope((await ingest({ autoEventTimeCoarse: true })).metadata) as PrecisionEnvelope | undefined;
    expect(coarse?.validFrom).toBe("2025-03-01T00:00:00.000Z");
    expect(coarse?.validFromPrecision).toBe("month");
    expect((await ingest()).metadata).not.toHaveProperty("omegaTemporal");
  });
});
