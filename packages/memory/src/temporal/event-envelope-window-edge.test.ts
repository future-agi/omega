import { describe, expect, it } from "vitest";

import { proposeEventTimeEnvelope } from "./event-envelope.js";

const RECORDED_AT = "2026-11-20T12:00:00.000Z";
const DAY_BEFORE = "2026-11-19T00:00:00.000Z";

describe("proposeEventTimeEnvelope judges the modifier word boundary against the real neighbouring character", () => {
  it("keeps the day envelope when a longer word ending in a modifier is cut by the window start", () => {
    // "Ruby" ends in the modifier "by". Whatever the hyphen count, the "by" is part of a longer word, not a modifier.
    for (let hyphens = 55; hyphens <= 70; hyphens += 1) {
      const envelope = proposeEventTimeEnvelope(`Notes: Ruby${"-".repeat(hyphens)}Yesterday we shipped.`, RECORDED_AT);
      expect(envelope?.validFrom, `${hyphens} hyphens`).toBe(DAY_BEFORE);
    }
  });

  it("keeps the day envelope when a longer word starting with a modifier is cut by the window end", () => {
    // "Backlog" starts with the modifier "back". It is a longer word, not a modifier.
    for (let hyphens = 55; hyphens <= 70; hyphens += 1) {
      const envelope = proposeEventTimeEnvelope(`Yesterday${"-".repeat(hyphens)}Backlog grooming ran long.`, RECORDED_AT);
      expect(envelope?.validFrom, `${hyphens} hyphens`).toBe(DAY_BEFORE);
    }
  });

  it("keeps the envelope at the exact edge counts that cut the word", () => {
    // 63 hyphens put the window start between the "u" and the "by" of "Ruby"; 60 put the window end right after "Back".
    expect(proposeEventTimeEnvelope(`Notes: Ruby${"-".repeat(63)}Yesterday we shipped.`, RECORDED_AT)?.validFrom).toBe(DAY_BEFORE);
    expect(proposeEventTimeEnvelope(`Yesterday${"-".repeat(60)}Backlog grooming ran long.`, RECORDED_AT)?.validFrom).toBe(DAY_BEFORE);
  });

  it("CONTROL: a real modifier word still abstains at the window edge on both sides", () => {
    expect(proposeEventTimeEnvelope(`Notes: by${"-".repeat(60)}Yesterday we shipped.`, RECORDED_AT)).toBeUndefined();
    expect(proposeEventTimeEnvelope(`Notes: by${"-".repeat(63)}Yesterday we shipped.`, RECORDED_AT)).toBeUndefined();
    expect(proposeEventTimeEnvelope(`Yesterday${"-".repeat(58)}back and forth.`, RECORDED_AT)).toBeUndefined();
    expect(proposeEventTimeEnvelope(`Yesterday${"-".repeat(60)}back and forth.`, RECORDED_AT)).toBeUndefined();
  });
});

describe("proposeEventTimeEnvelope keeps a number the modifier window end cuts", () => {
  // The window is 64 characters after the phrase. A sign and a digit inside it are a real offset, whatever digit run follows.
  const cases: ReadonlyArray<{ readonly name: string; readonly build: (spaces: number) => string; readonly digitOffset: (spaces: number) => number }> = [
    { name: "a plus offset", build: (n) => `Yesterday${" ".repeat(n)}+12 hours`, digitOffset: (n) => n + 1 },
    { name: "a minus offset", build: (n) => `Yesterday${" ".repeat(n)}-12 hours`, digitOffset: (n) => n + 1 },
    { name: "a sign then spaces then digits", build: (n) => `Yesterday +${" ".repeat(n)}12`, digitOffset: (n) => n + 2 }
  ];
  for (const { name, build, digitOffset } of cases) {
    it(`abstains for ${name} whose first digit is inside the window, at 55 to 70 spaces`, () => {
      for (let spaces = 55; spaces <= 70; spaces += 1) {
        if (digitOffset(spaces) >= 64) continue; // the digit is outside the window: nothing in the window names an offset
        expect(proposeEventTimeEnvelope(build(spaces), RECORDED_AT), `${spaces} spaces`).toBeUndefined();
      }
    });
  }

  it("CONTROL: with the digit outside the window the envelope is proposed, as before", () => {
    expect(proposeEventTimeEnvelope(`Yesterday${" ".repeat(63)}+12 hours`, RECORDED_AT)?.validFrom).toBe(DAY_BEFORE);
  });

  it("a leading digit run the window start cuts does not create a preceding modifier", () => {
    // "by" then a digit run glued to the phrase side: the cut run is not read as the modifier "by".
    for (let hyphens = 55; hyphens <= 70; hyphens += 1) {
      const envelope = proposeEventTimeEnvelope(`Notes: 12by${"-".repeat(hyphens)}Yesterday we shipped.`, RECORDED_AT);
      expect(envelope?.validFrom, `${hyphens} hyphens`).toBe(DAY_BEFORE);
    }
  });
});
