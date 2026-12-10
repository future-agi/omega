import { describe, expect, it } from "vitest";
import { criterionKey, criterionNameFrom, criterionTitle, FIVE_STEP_LABELS, judgementWords, parseCriterion, ago } from "./queue-scales.js";

describe("queue scales", () => {
  it("stores a thumbs criterion as its plain name and a five-step one with a suffix, and reads both back", () => {
    expect(criterionKey({ name: "helpful", scale: "thumbs" })).toBe("helpful");
    expect(criterionKey({ name: "quality", scale: "1-5" })).toBe("quality:1-5");
    expect(parseCriterion("quality:1-5")).toEqual({ name: "quality", scale: "1-5" });
    expect(parseCriterion("helpful")).toEqual({ name: "helpful", scale: "thumbs" });
    expect(parseCriterion("odd:key")).toEqual({ name: "odd:key", scale: "thumbs" });
  });
  it("words names and judgements for people", () => {
    expect(criterionTitle("answer_quality")).toBe("Answer quality");
    expect(criterionNameFrom("  Answer quality! ")).toBe("Answer_quality");
    expect(criterionNameFrom("!!")).toBeUndefined();
    expect(FIVE_STEP_LABELS).toHaveLength(5);
    expect(judgementWords(true, 1)).toBe("Thumbs up");
    expect(judgementWords(false, 0)).toBe("Thumbs down");
    expect(judgementWords("Good", 4)).toBe("Good (4 of 5)");
    expect(judgementWords("great", null)).toBe("great");
    expect(judgementWords(null, 0.5)).toBe("0.5");
    expect(judgementWords(null, null)).toBeUndefined();
  });
});

describe("ago", () => {
  const now = Date.parse("2026-11-22T12:00:00Z");
  it("reads a time as minutes, hours or days ago, and says so when it is not a time", () => {
    expect(ago("2026-11-22T11:59:40Z", now)).toBe("Just now");
    expect(ago("2026-11-22T11:57:00Z", now)).toBe("3 min ago");
    expect(ago("2026-11-22T11:00:00Z", now)).toBe("1 hour ago");
    expect(ago("2026-11-22T07:00:00Z", now)).toBe("5 hours ago");
    expect(ago("2026-11-20T12:00:00Z", now)).toBe("2 days ago");
    expect(ago("not a time", now)).toBe("Unknown time");
  });
});
