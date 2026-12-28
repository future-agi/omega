// The build's size budgets.
import { describe, expect, it } from "vitest";
import { AGENT_LIMIT_GZIP_BYTES, checkStudioUiBudgets, INITIAL_LIMIT_GZIP_BYTES, TOTAL_LIMIT_GZIP_BYTES } from "../../build/budgets.mjs";

describe("size budgets", () => {
  it("are 450 KB gzipped for the initial load, 640 KB for an agent's first view and 1,200 KB for everything", () => {
    expect(INITIAL_LIMIT_GZIP_BYTES).toBe(450 * 1024);
    expect(AGENT_LIMIT_GZIP_BYTES).toBe(640 * 1024);
    expect(TOTAL_LIMIT_GZIP_BYTES).toBe(1_200 * 1024);
    const files = [
      { name: "main.js", gzipBytes: 400 * 1024, initial: true }, { name: "agent.js", gzipBytes: 200 * 1024, initial: false, agent: true },
      { name: "sheet.js", gzipBytes: 500 * 1024, initial: false }
    ];
    const report = checkStudioUiBudgets({ indexGzipBytes: 1024, files });
    expect(report.problems).toEqual([]);
    // A view that loads when it is opened counts in the total alone.
    expect([report.initialGzipBytes, report.agentGzipBytes, report.totalGzipBytes]).toEqual([401 * 1024, 601 * 1024, 1_101 * 1024]);
    const over = checkStudioUiBudgets({ indexGzipBytes: 60 * 1024, files: [...files, { name: "big.js", gzipBytes: 200 * 1024, initial: false }] });
    expect(over.problems).toEqual([
      "initial load is 460.0 KB gzipped; the budget is 450.0 KB",
      "an agent's first view is 660.0 KB gzipped; the budget is 640.0 KB",
      "all assets are 1360.0 KB gzipped; the budget is 1200.0 KB"
    ]);
  });
});
