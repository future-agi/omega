import { describe, expect, it } from "vitest";
import { DEFAULT_RECALL_RETRIEVAL } from "./default-recall-retrieval.js";

describe("published default recall", () => {
  it("DEFAULT_RECALL_RETRIEVAL carries aggregateExpansion on", () => {
    expect((DEFAULT_RECALL_RETRIEVAL as Record<string, unknown>)["aggregateExpansion"]).toBe(true);
  });
});
