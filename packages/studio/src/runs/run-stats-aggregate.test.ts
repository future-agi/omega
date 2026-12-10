// The lifecycle rule of the run stats, on the rows the metrics mount's first tests used: only a valid ISO 8601 instant with a
// zone counts, only terminal runs feed the lifecycle, and an interval that runs backwards is left out.
import { describe, expect, it } from "vitest";
import { aggregateRunStats } from "./run-stats.js";

const START = "2026-01-01T00:00:00.000Z", END = "2026-01-01T00:00:02.500Z";
const row = (status: string, createdAt: unknown = START, updatedAt: unknown = END) => ({ status, createdAt, updatedAt }) as never;

describe("aggregateRunStats", () => {
  it("counts the valid terminal intervals and leaves out malformed, missing and backwards ones", () => {
    const stats = aggregateRunStats([row("succeeded"), row("succeeded", START, START), row("failed", "not-a-date"), row("cancelled", END, START),
      row("succeeded", null), row("failed", START, "Infinity"), row("running", START, "2030-01-01T00:00:00.000Z"), row("queued")]);
    expect(stats.runs).toMatchObject({ succeeded: 3, failed: 2, cancelled: 1, running: 1, queued: 1 });
    expect(stats.lifecycle).toEqual({ count: 2, sumSeconds: 2.5 });
    expect(stats.queue).toEqual({ pending: 1, running: 1 });
  });

  it("leaves out an instant that is not ISO 8601 with a zone, as the metrics mount always did", () => {
    for (const odd of ["12", "2026", "Jan 2 2026", "2026-01-01T00:00:00", "2026-01-01", "2026-01-01 00:00:00Z", "Thu, 01 Jan 2026 00:00:00 GMT", ""]) {
      expect(aggregateRunStats([row("succeeded", odd, END)]).lifecycle, `createdAt ${JSON.stringify(odd)}`).toEqual({ count: 0, sumSeconds: 0 });
      expect(aggregateRunStats([row("succeeded", START, odd)]).lifecycle, `updatedAt ${JSON.stringify(odd)}`).toEqual({ count: 0, sumSeconds: 0 });
    }
  });

  it("accepts a zone offset and fractional seconds", () => {
    expect(aggregateRunStats([row("failed", "2026-01-01T01:00:00+01:00", "2026-01-01T00:00:03Z")]).lifecycle).toEqual({ count: 1, sumSeconds: 3 });
    expect(aggregateRunStats([row("failed", "2026-01-01T00:00:00.5Z", "2026-01-01T00:00:01.25-00:00")]).lifecycle).toEqual({ count: 1, sumSeconds: 0.75 });
  });
});
