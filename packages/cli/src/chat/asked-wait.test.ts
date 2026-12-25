import { describe, expect, it } from "vitest";
import { askedWaitMs, namedWaitMs, waitInWords } from "./asked-wait.js";

describe("the wait a provider asks for", () => {
  it.each([
    [1, "1 s"],
    [20_000, "20 s"],
    [59_001, "1 minute"],
    [61_000, "2 minutes"],
    [3_600_000, "1 hour"],
    [5_400_000, "1 hour 30 minutes"],
    [7_200_000, "2 hours"],
  ])("%i ms is %s", (ms, words) => expect(waitInWords(ms)).toBe(words));

  it("is the longest one that an error or its cause names, and 0 without one", () => {
    const inner = Object.assign(new Error("429"), { retryAfterMs: 5_000 });
    expect(askedWaitMs(new Error("failed", { cause: inner }))).toBe(5_000);
    expect(namedWaitMs(new Error("failed", { cause: inner }))).toBe(0);
    expect(askedWaitMs(new Error("429 retry after 20 s"))).toBe(0);
  });
});
