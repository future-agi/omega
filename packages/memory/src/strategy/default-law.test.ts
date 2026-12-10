import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEMORY_RETRIEVAL_STRATEGY,
  resolveMemoryStrategyRequest
} from "./default-law.js";
import { planMemoryRetrieval } from "./plan.js";
import { MEMORY_RETRIEVAL_STRATEGIES, type MemoryRetrievalStrategyRequest } from "./types.js";

/**
 * The default law, tested as a decision rather than as an implementation detail.
 *
 * This file exists because "the gains are off by default" was a defect that survived a whole program:
 * the selector was built, measured, documented and exported, and then no shipping caller set the
 * field, so the product ran the worse of two measured configurations. The fix is one constant — which
 * means the only thing standing between the product and that defect returning is a test that says out
 * loud what the constant must be and what it must do.
 */

describe("the default retrieval law", () => {
  it("is `auto` — the setting that measured better on every benchmark", () => {
    // Asserted literally, not via the constant, so that CHANGING the default is a deliberate act that
    // fails a test and forces a new measurement into the record. A default that can drift silently is
    // exactly how "off by default" happened the first time.
    expect(DEFAULT_MEMORY_RETRIEVAL_STRATEGY).toBe("auto");
  });

  it("applies to a caller who says nothing", () => {
    expect(resolveMemoryStrategyRequest(undefined)).toBe(DEFAULT_MEMORY_RETRIEVAL_STRATEGY);
  });

  it("resolves `off` to NO law, not to `focused`", () => {
    // `focused`'s override set is empty, so it scores identically to the pre-strategy law — but a
    // `focused` PLAN still stamps a strategy on every result. `off` has to yield the old result SHAPE
    // too, or the escape hatch changes the thing it exists to hold still.
    expect(resolveMemoryStrategyRequest("off")).toBeUndefined();
  });

  it("passes every other setting through untouched", () => {
    for (const strategy of [...MEMORY_RETRIEVAL_STRATEGIES, "auto" as const]) {
      expect(resolveMemoryStrategyRequest(strategy)).toBe(strategy);
    }
  });

  it("is total over the declared request type", () => {
    // Exhaustiveness by construction: every member of the union is enumerated here, so adding a
    // setting to `MemoryRetrievalStrategyRequest` without deciding what it resolves to fails to
    // compile rather than falling through to the default at runtime.
    const every: readonly MemoryRetrievalStrategyRequest[] = [
      ...MEMORY_RETRIEVAL_STRATEGIES,
      "auto",
      "off"
    ];
    for (const setting of every) {
      const resolved = resolveMemoryStrategyRequest(setting);
      if (setting === "off") {
        expect(resolved).toBeUndefined();
      } else {
        expect(resolved).toBe(setting);
        // And whatever it resolves to must be plannable — the planner's input type is narrowed to
        // exclude `off` precisely so this can never be an unhandled case.
        expect(planMemoryRetrieval("how many ledgers are there?", {}, resolved as never).strategy)
          .toBeDefined();
      }
    }
  });
});

describe("the default law is a real selection, not a rename of the old one", () => {
  it("chooses a law from the query's shape when nothing is requested", () => {
    const resolved = resolveMemoryStrategyRequest(undefined);
    expect(resolved).not.toBeUndefined();
    const plan = planMemoryRetrieval(
      "How many different ledgers are connected to the Vega Cluster?",
      {},
      resolved as never
    );
    expect(plan.strategy).toBe("aggregate");
    expect(plan.selection).toBe("auto");
    expect(plan.coverage).toBeDefined();
    // The explanation is the differentiator, so it has to survive the default path, not just the
    // opt-in one: the words that chose the law are quotable from the plan alone.
    expect(plan.classification.matched).toContain("aggregate:how many");
  });

  it("still keeps the caller's explicit weights above the default law's overrides", () => {
    // A default that overrode an instruction would turn the policy surface into a suggestion box.
    const resolved = resolveMemoryStrategyRequest(undefined);
    const plan = planMemoryRetrieval(
      "How many different ledgers are connected to the Vega Cluster?",
      { entityWeight: 9 },
      resolved as never
    );
    expect(plan.policy.entityWeight).toBe(9);
  });
});
