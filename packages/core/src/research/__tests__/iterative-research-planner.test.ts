import { describe, expect, it } from "vitest";
import {
  IterativeResearchPlanner,
  type ResearchPlannerTelemetryEvent,
} from "../iterative-research-planner.js";

describe("IterativeResearchPlanner", () => {
  it("runs multi-hop retrieval, verifies citations, and emits telemetry events", async () => {
    const events: ResearchPlannerTelemetryEvent[] = [];
    const planner = new IterativeResearchPlanner({
      maxHops: 2,
      minCoverageRatio: 1.0,
      retrieve: async (sq) => [
        {
          id: `src-${sq.id}`,
          url: `https://example.org/${sq.id}`,
          title: `Source for ${sq.text}`,
          snippet: `Evidence supporting ${sq.text}`,
          subQueryId: sq.id,
        },
      ],
      extractClaims: async (_query, sources) => [
        {
          id: "c1",
          statement: "Primary finding supported by retrieved evidence",
          citedSourceIds: sources.map((s) => s.id),
        },
      ],
    });

    const unsubscribe = planner.subscribe((ev) => events.push(ev));
    const result = await planner.runPlan("Compare distributed locking and optimistic concurrency");
    unsubscribe();

    expect(result.hopsExecuted).toBe(1);
    expect(result.coverage.readyForSynthesis).toBe(true);
    expect(result.verifications).toHaveLength(1);
    expect(result.verifications[0]?.verified).toBe(true);
    expect(events.map((e) => e.type)).toEqual([
      "research:plan_started",
      "research:subqueries_generated",
      "research:sources_retrieved",
      "research:gaps_detected",
      "research:claims_verified",
      "research:plan_completed",
    ]);
  });

  it("flags unverified claims when cited source IDs are missing", () => {
    const planner = new IterativeResearchPlanner({
      retrieve: async () => [],
    });

    const checks = planner.verifyClaimsAgainstCitations(
      [
        {
          id: "c-bad",
          statement: "Claim referencing unknown source",
          citedSourceIds: ["missing-id"],
        },
      ],
      [],
    );

    expect(checks[0]?.verified).toBe(false);
    expect(checks[0]?.missingSourceIds).toEqual(["missing-id"]);
  });
});
