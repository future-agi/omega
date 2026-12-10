import { describe, expect, it } from "vitest";

import { proposeEventTimeEnvelope } from "./event-envelope.js";

const WRITTEN = "2026-05-10T12:00:00Z";
const coarse = (text: string) => proposeEventTimeEnvelope(text, WRITTEN, { coarse: true });

describe("named periods: false positives abstain", () => {
  const abstain: ReadonlyArray<readonly [string, string]> = [
    ["two years", "We moved in 2023 and 2024."],
    ["two years or", "We moved in 2019 or 2020."],
    ["two years month form", "We moved in March 2023 and 2024."],
    ["last month name beside a year", "We moved last March and again in 2019."],
    ["address", "He lives in 1600 Pennsylvania Avenue."],
    ["count", "We saw an increase in 2023 cases."],
    ["rooms", "It was in 1999 rooms."],
    ["room", "Room in 2023 is free."],
    ["day date, day first", "We moved on 5 March 2026."],
    ["day date, ordinal", "We moved on 5th March 2026."],
    ["day date, trailing day", "We moved in March 2026, 5 of us."],
    ["lower case verb", "We will march 2023 miles."],
    ["lower case after a verb phrase", "They march 2023 steps."],
    ["single quotes", "I read 'March 2023' last night."],
    ["double quotes", 'The report "March 2023 Review" is out.'],
    ["quoted year", 'The film "in 2023" is out.']
  ];
  for (const [name, text] of abstain) it(`${name}: ${text}`, () => expect(coarse(text)).toBeUndefined());
});

describe("named periods: ordinary dates still date", () => {
  const dates: ReadonlyArray<readonly [string, string, string, string]> = [
    ["month", "August 2023 was hot.", "2023-08-01T00:00:00.000Z", "month"],
    ["month of", "We moved in March of 2023.", "2023-03-01T00:00:00.000Z", "month"],
    ["year at", "We met in 2023 at the fair.", "2023-01-01T00:00:00.000Z", "year"],
    ["year end", "We moved in 2023.", "2023-01-01T00:00:00.000Z", "year"],
    ["year comma", "In 2023, we moved.", "2023-01-01T00:00:00.000Z", "year"],
    ["year and", "We moved in 2023 and it rained.", "2023-01-01T00:00:00.000Z", "year"],
    ["last December", "We moved last December.", "2025-12-01T00:00:00.000Z", "month"],
    ["same year twice", "In 2023, we moved, and in 2023, we painted.", "2023-01-01T00:00:00.000Z", "year"],
    ["apostrophe is not a quote", "We'd moved in 2023 and it's fine.", "2023-01-01T00:00:00.000Z", "year"],
    ["early month", "We moved in early March 2023.", "2023-03-01T00:00:00.000Z", "month"]
  ];
  for (const [name, text, validFrom, precision] of dates) {
    it(`${name}: ${text}`, () => {
      const envelope = coarse(text);
      expect(envelope?.validFrom).toBe(validFrom);
      expect(envelope?.validFromPrecision).toBe(precision);
    });
  }
  it("is off without coarse", () => {
    expect(proposeEventTimeEnvelope("We moved in 2023.", WRITTEN)).toBeUndefined();
  });
});
