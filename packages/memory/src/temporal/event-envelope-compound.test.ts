import { describe, expect, it } from "vitest";
import { proposeEventTimeEnvelope } from "./event-envelope.js";

const NOW = "2026-03-03T12:34:56.000Z";

// RED2 composes the original proposer first: a missing module is not the intended failure.
describe("event-time compound-expression safety", () => {
  it("RED2 B2-L1 proposer abstains on day before yesterday", () => {
    expect(proposeEventTimeEnvelope("The day before yesterday I moved.", NOW)).toBeUndefined();
  });

  it("RED2 B2-L1 proposer abstains on day after yesterday", () => {
    expect(proposeEventTimeEnvelope("The day after yesterday I moved.", NOW)).toBeUndefined();
  });

  it("RED2 B2-L1 proposer abstains on two days before yesterday", () => {
    expect(proposeEventTimeEnvelope("Two days before yesterday I moved.", NOW)).toBeUndefined();
  });

  it("RED2 B2-L1 proposer abstains on before two days ago", () => {
    expect(proposeEventTimeEnvelope("I moved before two days ago.", NOW)).toBeUndefined();
  });

  it("RED2 B2-L1 proposer abstains on two days after two weeks ago", () => {
    expect(proposeEventTimeEnvelope("Two days after two weeks ago I moved.", NOW)).toBeUndefined();
  });

  it("RED2 B2-L1 proposer abstains on yesterday minus two days", () => {
    expect(proposeEventTimeEnvelope("Yesterday minus two days I moved.", NOW)).toBeUndefined();
  });

  it("RED2 B2-L1 proposer abstains on two days ago plus one day", () => {
    expect(proposeEventTimeEnvelope("Two days ago plus one day I moved.", NOW)).toBeUndefined();
  });

  it("RED2 B2-L1 proposer abstains on deduplicated mixed-case compound", () => {
    expect(proposeEventTimeEnvelope("Yesterday I packed; the day before YESTERDAY I moved.", NOW)).toBeUndefined();
  });

  it("RED2 B2-L1 proposer abstains on hyphenated day-before-yesterday", () => {
    expect(proposeEventTimeEnvelope("The day-before-yesterday I moved.", NOW)).toBeUndefined();
  });

  it("B2-L1 control: the day after tomorrow remains untimed", () => {
    expect(proposeEventTimeEnvelope("The day after tomorrow I move.", NOW)).toBeUndefined();
  });

  it("B2-L1 control: complete supported day phrases still propose", () => {
    for (const text of ["Yesterday I moved.", "I moved yesterday.", "Before moving I packed. Yesterday I moved."]) {
      expect(proposeEventTimeEnvelope(text, NOW)).toMatchObject({
        validFrom: "2026-03-02T00:00:00.000Z", recordedAt: NOW, coverage: "asserted"
      });
    }
    expect(proposeEventTimeEnvelope("Two days ago I moved.", NOW)).toMatchObject({
      validFrom: "2026-03-01T00:00:00.000Z", recordedAt: NOW, coverage: "asserted"
    });
  });
});
