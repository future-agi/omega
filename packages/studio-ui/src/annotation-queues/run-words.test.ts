// Plain words for a run in a list: relative time and the first line of a run's input.
import { describe, expect, it } from "vitest";
import { firstLine, relativeTime } from "./run-words.js";

const NOW = Date.parse("2026-11-22T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

describe("relativeTime", () => {
  it("says minutes and hours in plain words", () => {
    expect(relativeTime(ago(3 * MIN), NOW)).toBe("3 min ago");
    expect(relativeTime(ago(MIN), NOW)).toBe("1 min ago");
    expect(relativeTime(ago(59 * MIN), NOW)).toBe("59 min ago");
    expect(relativeTime(ago(2 * HOUR), NOW)).toBe("2 hours ago");
    expect(relativeTime(ago(HOUR), NOW)).toBe("1 hour ago");
  });
  it("says yesterday for the day before", () => {
    expect(relativeTime(ago(30 * HOUR), NOW)).toBe("yesterday");
  });
  it("falls back to a short date for older runs, never raw ISO text", () => {
    const text = relativeTime("2026-10-01T09:00:00.000Z", NOW);
    expect(text).toMatch(/Oct/);
    expect(text).not.toMatch(/2026-10-01|T09:00|\.000Z/);
    expect(relativeTime(ago(40 * DAY), NOW)).not.toMatch(/ago|T\d\d:/);
  });
  it("has a short plain phrase for the last few seconds, without the word now", () => {
    const text = relativeTime(ago(10_000), NOW);
    expect(text).toMatch(/ago/);
    expect(text).not.toMatch(/\bnow\b/i);
  });
  it("does not throw on text that is not a time", () => {
    expect(() => relativeTime("not a time", NOW)).not.toThrow();
    expect(typeof relativeTime("not a time", NOW)).toBe("string");
  });
  it("uses the clock when no time is given", () => {
    expect(relativeTime(new Date(Date.now() - 5 * MIN).toISOString())).toBe("5 min ago");
  });
});

describe("firstLine", () => {
  it("takes a string input's first non-empty line", () => {
    expect(firstLine("Hello there")).toBe("Hello there");
    expect(firstLine("\n\n  Second try  \nmore")).toBe("Second try");
  });
  it("reads the common input shapes", () => {
    expect(firstLine({ message: "from message" })).toBe("from message");
    expect(firstLine({ input: "from input" })).toBe("from input");
    expect(firstLine({ question: "from question\nline two" })).toBe("from question");
    expect(firstLine({ messages: [{ role: "user", content: "first" }, { role: "assistant", content: "ok" }, { role: "user", content: "last one" }] })).toBe("last one");
    expect(firstLine({ other: 4, text: "first string value" })).toBe("first string value");
  });
  it("trims long text to about 90 characters with an ellipsis", () => {
    const text = firstLine("word ".repeat(60));
    expect(text).toBeDefined();
    expect(text!.length).toBeLessThanOrEqual(92);
    expect(text!.length).toBeGreaterThan(60);
    expect(text!.endsWith("…")).toBe(true);
    expect(firstLine("short")).toBe("short");
  });
  it("keeps an emoji whole when it fits and omits it when it straddles the cut", () => {
    const prefix = "a".repeat(88);
    expect(firstLine(`${prefix}b🌍more`)).toBe(`${prefix}b…`);
    expect(firstLine(`${prefix}🌍more`)).toBe(`${prefix}🌍…`);
  });
  it("is undefined when there is no text", () => {
    for (const input of [undefined, null, "", "   \n ", {}, [], 42, { n: 1 }, { messages: [] }]) expect(firstLine(input)).toBeUndefined();
  });
  it("reads only own properties", () => {
    const inherited = Object.create({ message: "from the prototype" }) as unknown;
    expect(firstLine(inherited)).toBeUndefined();
  });
});
