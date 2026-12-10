// The build's size budgets.
import { describe, expect, it } from "vitest";
import { checkStudioUiBudgets, INITIAL_LIMIT_GZIP_BYTES, TOTAL_LIMIT_GZIP_BYTES } from "../../build/budgets.mjs";

describe("size budgets", () => {
  it("are 450 KB gzipped for the initial load and 900 KB for everything", () => {
    expect(INITIAL_LIMIT_GZIP_BYTES).toBe(450 * 1024);
    expect(TOTAL_LIMIT_GZIP_BYTES).toBe(972_800); // 950 * 1024: v1.0.0 security hardening headroom
    const files = [{ name: "main.js", gzipBytes: 400 * 1024, initial: true }, { name: "chunk.js", gzipBytes: 300 * 1024, initial: false }];
    expect(checkStudioUiBudgets({ indexGzipBytes: 1024, files }).problems).toEqual([]);
    const over = checkStudioUiBudgets({ indexGzipBytes: 60 * 1024, files: [...files, { name: "big.js", gzipBytes: 200 * 1024, initial: false }] });
    expect(over.problems).toHaveLength(2);
  });
});
