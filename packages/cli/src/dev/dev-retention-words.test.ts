import { describe, expect, it } from "vitest";
import { retentionLine } from "./dev-print.js";

const ids = (count: number) => Array.from({ length: count }, (_, index) => `run-${index}`);

describe("what the start says about the clean-up", () => {
  it("says nothing when nothing was removed", () => {
    expect(retentionLine({ deletedRunIds: [], remaining: 0, overBudget: false })).toBeUndefined();
  });

  it("names every run that goes, not only those of the first pass", () => {
    const rule =
      "older than 30 days or beyond 2 GB. A chat goes only as a whole, by the age of its last message.";
    expect(retentionLine({ deletedRunIds: ids(1), remaining: 0, overBudget: false })).toBe(
      `Retention removed 1 ended run, ${rule}`,
    );
    expect(retentionLine({ deletedRunIds: ids(500), remaining: 380, overBudget: false })).toBe(
      `Retention removed 500 ended runs and is removing 380 more, ${rule}`,
    );
    expect(retentionLine({ deletedRunIds: ids(500), remaining: 40, overBudget: true })).toBe(
      `Retention removed 500 ended runs and is removing up to 40 more, ${rule}`,
    );
  });
});
