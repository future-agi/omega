import { describe, expect, it } from "vitest";
import type { RuntimeMiddleware } from "./runtime-middleware.js";

async function factory(customDetectors: Record<string, RegExp>): Promise<RuntimeMiddleware> {
  const module = await import("./prebuilt-middleware.js");
  return (module.piiRedactionMiddleware as (options: { customDetectors: Record<string, RegExp> }) => RuntimeMiddleware)({ customDetectors });
}

describe("PII custom detectors: overlapping alternation under an unbounded quantifier", () => {
  it.each([
    ["(a|a)+", /(a|a)+$/],
    ["(a|ab)*c", /(a|ab)*c/],
    ["(\\d|\\d\\d)+", /(\d|\d\d)+x/],
    ["(?:x|x+)*", /(?:x|x+)*y/],
    ["(a|.)+", /(a|.)+b/],
    ["([a-c]|b)+", /([a-c]|b)+d/],
    ["(a|ab){2,}", /(a|ab){2,}c/]
  ])("rejects %s with a TypeError", async (_name, pattern) => {
    await expect(factory({ bad: pattern })).rejects.toBeInstanceOf(TypeError);
  });

  it.each([
    ["(a|b)+", /(a|b)+c/],
    ["(\\d{3}|[a-z]{2})+", /(\d{3}|[a-z]{2})+/],
    ["(foo|bar)*", /(foo|bar)*baz/],
    ["(a|ab){1,3}", /(a|ab){1,3}c/],
    ["(a|a)", /(a|a)c/]
  ])("accepts %s", async (_name, pattern) => {
    await expect(factory({ ok: pattern })).resolves.toBeDefined();
  });
});
