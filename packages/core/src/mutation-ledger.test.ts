import { describe, expect, it } from "vitest";
import { MutationLedger, type MutationEntry } from "./mutation-ledger.js";

describe("MutationLedger", () => {
  it("records, filters, notifies listeners, and summarizes mutations", () => {
    let clock = 100;
    const seen: MutationEntry[] = [];
    const ledger = new MutationLedger({
      now: () => (clock += 50),
      onMutation: (e) => seen.push(e),
    });

    ledger.recordMutation({
      category: "file",
      action: "edit",
      target: "src/app.ts",
      toolName: "edit_file",
      summary: "fix null check",
    });
    ledger.recordMutation({
      category: "api",
      action: "POST /orders",
      target: "order-42",
      reversible: false,
    });

    expect(seen).toHaveLength(2);
    expect(ledger.getMutations({ category: "file" })).toHaveLength(1);

    const summary = ledger.summarizeMutations();
    expect(summary.totalMutations).toBe(2);
    expect(summary.byCategory.file).toBe(1);
    expect(summary.byCategory.api).toBe(1);
    expect(summary.irreversibleCount).toBe(1);
    expect(summary.uniqueTargets).toEqual(["src/app.ts", "order-42"]);
    expect(summary.markdown).toContain("[irreversible]");
  });
});
