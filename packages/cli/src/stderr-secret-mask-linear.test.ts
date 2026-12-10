import { describe, expect, it } from "vitest";
import * as cliMain from "./cli-main.js";

// Standard error is masked on the way out. This case needs the masker's linear URL rule;
// on the earlier quadratic rule it does not finish.

const withSecretsMaskedOnStderr = (cliMain as unknown as { readonly withSecretsMaskedOnStderr: <T>(run: () => Promise<T>) => Promise<T> }).withSecretsMaskedOnStderr;

describe("standard error masking stays linear", () => {
  it("a 1 MB write with no space or punctuation arrives whole within 5 s", async () => {
    const original = process.stderr.write;
    const written: unknown[] = [];
    process.stderr.write = ((chunk: unknown): boolean => { written.push(chunk); return true; }) as typeof process.stderr.write;
    const run = "abcdefghij0123456789".repeat(52_429);
    expect(run.length).toBeGreaterThan(1_048_576);
    try {
      const started = performance.now();
      await withSecretsMaskedOnStderr(async () => {
        process.stderr.write(run);
      });
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(written).toEqual([run]);
    } finally {
      process.stderr.write = original;
    }
  }, 30_000);
});
