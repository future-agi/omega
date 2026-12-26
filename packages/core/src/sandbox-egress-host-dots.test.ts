import { describe, expect, it } from "vitest";
import { normalizeEgressHost } from "./sandbox-egress-allowlist.js";

describe("a host name with dots", () => {
  it("loses the dots at its end, and only those", () => {
    for (const [host, expected] of [
      ["Example.com", "example.com"],
      ["example.com.", "example.com"],
      ["example.com...", "example.com"],
      ["a..b..", "a..b"],
      ["...", ""],
      ["", ""],
      ["..a", "..a"],
      ["[::1]", "::1"],
      [" example.com. ", "example.com"],
    ] as const)
      expect(normalizeEgressHost(host), host).toBe(expected);
  });

  it("is read in a time that grows with its length", () => {
    const best = (size: number): number => {
      const host = `${".".repeat(size)}x`;
      return Math.min(
        ...[0, 1, 2].map(() => {
          const start = performance.now();
          normalizeEgressHost(host);
          return performance.now() - start;
        }),
      );
    };
    // Four times the dots may take about four times as long; below 50 ms the clock decides.
    const once = best(50_000);
    const four = best(200_000);
    expect(four < 50 || four / once < 9, `${once} ms, then ${four} ms`).toBe(true);
  });
});
