import { describe, expect, it } from "vitest";
import {
  OMEGA_SOCIETY_EMERGENCE_PROTOCOL,
  formSociety,
  type SocietyCandidate,
  type SocietyRole,
  type FormedSocietyPlan,
  type EmergenceBidRecord,
} from "./society-emergence.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const GOAL = "Build a distributed web scraper that respects rate limits and stores results reliably";

const CANDIDATES: readonly SocietyCandidate[] = [
  {
    id: "agent:coordinator",
    name: "Coordinator",
    capabilities: "orchestration coordination scheduling task management workflow",
  },
  {
    id: "agent:scraper",
    name: "Scraper",
    capabilities: "web scraping HTTP requests rate limiting crawling extraction",
  },
  {
    id: "agent:storage",
    name: "StorageAgent",
    capabilities: "database storage persistence reliable write read queries",
  },
  {
    id: "agent:monitor",
    name: "Monitor",
    capabilities: "monitoring health checks alerts metrics observability",
  },
];

const ROLES: readonly SocietyRole[] = [
  {
    name: "coordinator",
    description: "orchestration workflow scheduling coordination task",
    required: true,
  },
  {
    name: "scraper",
    description: "web scraping HTTP crawling rate limiting extraction",
    required: true,
  },
  {
    name: "storage",
    description: "database storage persistence reliable write",
    required: true,
  },
  {
    name: "monitor",
    description: "monitoring health checks alerts observability",
    required: false,
  },
];

// ---------------------------------------------------------------------------
// Test: provider's scores drive assignment (NOT static order)
// ---------------------------------------------------------------------------

describe("OMEGA_SOCIETY_EMERGENCE_PROTOCOL constant", () => {
  it("equals the versioned protocol string", () => {
    expect(OMEGA_SOCIETY_EMERGENCE_PROTOCOL).toBe("omega-society-emergence/v1");
  });
});

describe("formSociety — provider-driven bid assignment", () => {
  it("assigns the highest-scoring candidate to each role, not by roster insertion order", async () => {
    // The mock provider does keyword-overlap scoring. Each role description is seeded with
    // words that only one candidate has in their capabilities, so the correct agent always
    // wins. We pass the candidates in a shuffled order to prove insertion order is NOT
    // the deciding factor.
    const shuffledCandidates: SocietyCandidate[] = [
      CANDIDATES[3]!, // Monitor
      CANDIDATES[2]!, // StorageAgent
      CANDIDATES[0]!, // Coordinator
      CANDIDATES[1]!, // Scraper
    ];

    const plan = await formSociety({
      goal: GOAL,
      candidates: shuffledCandidates,
      roles: ROLES,
      provider: createMockEmergenceProvider(),
      planId: "plan_deterministic_test",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(plan.status).toBe("formed");
    expect(plan.protocol).toBe(OMEGA_SOCIETY_EMERGENCE_PROTOCOL);
    expect(plan.planId).toBe("plan_deterministic_test");
    expect(plan.assignments).toHaveLength(ROLES.length); // all 4 roles filled

    // Each named role should be won by the agent whose capabilities best match it.
    const byRole = Object.fromEntries(plan.assignments.map((a) => [a.roleName, a]));

    // Coordinator role has "orchestration workflow scheduling coordination task" —
    // only the Coordinator candidate has those words.
    expect(byRole["coordinator"]?.candidateId).toBe("agent:coordinator");

    // Scraper role: Scraper candidate dominates on "scraping HTTP crawling rate".
    expect(byRole["scraper"]?.candidateId).toBe("agent:scraper");

    // Storage role: StorageAgent dominates on "storage persistence reliable write".
    expect(byRole["storage"]?.candidateId).toBe("agent:storage");

    // Monitor role: Monitor dominates on "monitoring health checks alerts observability".
    expect(byRole["monitor"]?.candidateId).toBe("agent:monitor");
  });

  it("produces bids for every candidate × role pair", async () => {
    const plan = await formSociety({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      provider: createMockEmergenceProvider(),
      planId: "plan_bids_test",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(plan.bids).toHaveLength(CANDIDATES.length * ROLES.length);

    // All bids succeeded (mock never throws).
    for (const bid of plan.bids) {
      expect(bid.providerOk).toBe(true);
      expect(bid.fitScore).toBeGreaterThanOrEqual(0);
      expect(bid.fitScore).toBeLessThanOrEqual(100);
    }
  });

  it("is deterministic: identical input + mock provider produces identical plan", async () => {
    const opts = {
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      provider: createMockEmergenceProvider(),
      planId: "plan_determinism",
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const plan1 = await formSociety(opts);
    const plan2 = await formSociety(opts);

    expect(plan1.assignments).toStrictEqual(plan2.assignments);
    expect(plan1.bids).toStrictEqual(plan2.bids);
    expect(plan1.status).toBe(plan2.status);
  });
});

// ---------------------------------------------------------------------------
// Fail-closed: empty roster
// ---------------------------------------------------------------------------

describe("formSociety — fail-closed: empty roster", () => {
  it("returns a blocked plan when candidates is empty", async () => {
    const plan = await formSociety({
      goal: GOAL,
      candidates: [],
      roles: ROLES,
      provider: createMockEmergenceProvider(),
      planId: "plan_empty_roster",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(plan.status).toBe("blocked");
    expect(plan.blockedReason).toMatch(/empty_roster/);
    expect(plan.assignments).toHaveLength(0);
    expect(plan.bids).toHaveLength(0);
  });

  it("returns a blocked plan when roles list is empty", async () => {
    const plan = await formSociety({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: [],
      provider: createMockEmergenceProvider(),
      planId: "plan_empty_roles",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(plan.status).toBe("blocked");
    expect(plan.blockedReason).toMatch(/empty_roles/);
    expect(plan.assignments).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Fail-closed: provider error
// ---------------------------------------------------------------------------

describe("formSociety — fail-closed: provider failure", () => {
  function makeAlwaysThrowProvider(): ModelProvider {
    return {
      id: "always-throw",
      supports: ["text"],
      async generate(_req: ModelRequest): Promise<ModelResponse> {
        throw new Error("simulated provider failure");
      },
    };
  }

  it("returns a blocked plan when the provider throws for all candidates on a required role", async () => {
    const plan = await formSociety({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      provider: makeAlwaysThrowProvider(),
      planId: "plan_provider_error",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(plan.status).toBe("blocked");
    expect(plan.blockedReason).toMatch(/provider_failure_for_required_role/);
    // All bids should be recorded with providerOk: false.
    for (const bid of plan.bids) {
      expect(bid.providerOk).toBe(false);
      expect(bid.fitScore).toBe(-1);
      expect(bid.providerError).toBeTruthy();
    }
    expect(plan.assignments).toHaveLength(0);
  });

  it("does not block on provider failure for an optional role when required roles pass", async () => {
    // Throw only for the "monitor" (optional) role, succeed for required ones.
    const selectiveProvider: ModelProvider = {
      id: "selective-throw",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const content = typeof req.messages[0]?.content === "string"
          ? req.messages[0].content
          : "";
        if (content.includes("ROLE: monitor")) {
          throw new Error("optional role failure");
        }
        // Return a valid fixed score for non-monitor roles.
        return { content: JSON.stringify({ fitScore: 50, rationale: "acceptable fit" }) };
      },
    };

    const plan = await formSociety({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      provider: selectiveProvider,
      planId: "plan_optional_role_failure",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    // Should still form — optional role was the only one that failed.
    expect(plan.status).toBe("formed");

    // The monitor role should be absent from assignments because all bids failed.
    const monitorAssignment = plan.assignments.find((a) => a.roleName === "monitor");
    expect(monitorAssignment).toBeUndefined();

    // Required roles should be assigned.
    const assignedRoles = plan.assignments.map((a) => a.roleName);
    expect(assignedRoles).toContain("coordinator");
    expect(assignedRoles).toContain("scraper");
    expect(assignedRoles).toContain("storage");
  });
});

// ---------------------------------------------------------------------------
// Provider injectability
// ---------------------------------------------------------------------------

describe("formSociety — real provider is injectable", () => {
  it("uses the capability scorer when none is supplied", async () => {
    const plan = await formSociety({
      goal: "simple goal",
      candidates: [{ id: "a1", name: "Alpha", capabilities: "research search" }],
      roles: [{ name: "researcher", description: "research search analysis", required: true }],
      planId: "plan_default_mock",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(plan.providerId).toBe("capability-scorer");
    expect(plan.status).toBe("formed");
  });

  it("uses the injected custom provider and its scores dominate assignment", async () => {
    // Custom provider: score 99 only for candidate "preferred", 10 for all others.
    const preferredId = "agent:preferred";
    const customProvider: ModelProvider = {
      id: "custom-test-provider",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const content = typeof req.messages[0]?.content === "string"
          ? req.messages[0].content
          : "";
        const score = content.includes("CANDIDATE: Preferred") ? 99 : 10;
        return { content: JSON.stringify({ fitScore: score, rationale: `score=${score}` }) };
      },
    };

    const candidates: SocietyCandidate[] = [
      { id: "agent:other", name: "Other", capabilities: "general" },
      { id: preferredId, name: "Preferred", capabilities: "general" },
      { id: "agent:last", name: "Last", capabilities: "general" },
    ];

    const plan = await formSociety({
      goal: "any goal",
      candidates,
      roles: [{ name: "lead", description: "leading role", required: true }],
      provider: customProvider,
      planId: "plan_custom_provider",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(plan.status).toBe("formed");
    expect(plan.providerId).toBe("custom-test-provider");
    expect(plan.assignments[0]?.candidateId).toBe(preferredId);
    expect(plan.assignments[0]?.fitScore).toBe(99);
  });
});

// ---------------------------------------------------------------------------
// Protocol + shape invariants
// ---------------------------------------------------------------------------

describe("FormedSocietyPlan shape", () => {
  it("carries the protocol constant and all required fields when formed", async () => {
    const plan = await formSociety({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      provider: createMockEmergenceProvider(),
      planId: "plan_shape",
      createdAt: "2026-06-01T00:00:00.000Z",
    });

    expect(plan.protocol).toBe("omega-society-emergence/v1");
    expect(typeof plan.planId).toBe("string");
    expect(typeof plan.createdAt).toBe("string");
    expect(typeof plan.goal).toBe("string");
    expect(plan.status).toBe("formed");
    expect(Array.isArray(plan.assignments)).toBe(true);
    expect(Array.isArray(plan.bids)).toBe(true);
    expect(typeof plan.providerId).toBe("string");
    // blockedReason must not be present on a formed plan.
    expect(plan.blockedReason).toBeUndefined();
  });

  it("carries blockedReason when blocked", async () => {
    const plan = await formSociety({
      goal: GOAL,
      candidates: [],
      roles: ROLES,
      planId: "plan_blocked_shape",
      createdAt: "2026-06-01T00:00:00.000Z",
    });

    expect(plan.status).toBe("blocked");
    expect(typeof plan.blockedReason).toBe("string");
    expect(plan.blockedReason!.length).toBeGreaterThan(0);
  });

  it("bid records reference the correct candidateId and roleName", async () => {
    const plan = await formSociety({
      goal: GOAL,
      candidates: CANDIDATES.slice(0, 2),
      roles: ROLES.slice(0, 2),
      provider: createMockEmergenceProvider(),
      planId: "plan_bid_refs",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const expectedPairs = new Set(
      [CANDIDATES[0]!, CANDIDATES[1]!].flatMap((c) =>
        [ROLES[0]!, ROLES[1]!].map((r) => `${c.id}|${r.name}`),
      ),
    );

    for (const bid of plan.bids) {
      expect(expectedPairs.has(`${bid.candidateId}|${bid.roleName}`)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Mock provider unit tests
// ---------------------------------------------------------------------------

describe("createMockEmergenceProvider", () => {
  it("scores higher when capabilities closely match the role description", async () => {
    const provider = createMockEmergenceProvider();
    const highFitPrompt = [
      "GOAL: test",
      "",
      "ROLE: researcher",
      "ROLE DESCRIPTION: research search data analysis",
      "",
      "CANDIDATE: Alpha",
      "CANDIDATE CAPABILITIES: research search data analysis expert",
      "",
      'Respond with JSON: { "fitScore": <number>, "rationale": "<string>" }',
    ].join("\n");

    const lowFitPrompt = [
      "GOAL: test",
      "",
      "ROLE: researcher",
      "ROLE DESCRIPTION: research search data analysis",
      "",
      "CANDIDATE: Beta",
      "CANDIDATE CAPABILITIES: cooking recipes gardening",
      "",
      'Respond with JSON: { "fitScore": <number>, "rationale": "<string>" }',
    ].join("\n");

    const highResp = await provider.generate({
      agent: { id: "x", name: "x", instructions: "", model: "mock" },
      messages: [{ role: "user", content: highFitPrompt }],
      tools: [],
      modalities: ["text"],
    });

    const lowResp = await provider.generate({
      agent: { id: "x", name: "x", instructions: "", model: "mock" },
      messages: [{ role: "user", content: lowFitPrompt }],
      tools: [],
      modalities: ["text"],
    });

    const highText = typeof highResp.content === "string" ? highResp.content : "";
    const lowText = typeof lowResp.content === "string" ? lowResp.content : "";
    const highScore = JSON.parse(highText).fitScore as number;
    const lowScore = JSON.parse(lowText).fitScore as number;

    expect(highScore).toBeGreaterThan(lowScore);
  });
});

describe("formSociety — no role filled", () => {
  const optionalOnly: readonly SocietyRole[] = ROLES.filter((role) => role.required === false);

  it("blocks with provider_failure_for_every_role when every bid on optional-only roles failed", async () => {
    const failing: ModelProvider = {
      id: "always-fails",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        throw new Error("down");
      },
    };
    const plan = await formSociety({ goal: "watch the crawler", candidates: CANDIDATES, roles: optionalOnly, provider: failing, planId: "plan_none", createdAt: "2026-01-01T00:00:00.000Z" });
    expect(plan.status).toBe("blocked");
    expect(plan.blockedReason).toBe("provider_failure_for_every_role");
    expect(plan.assignments).toEqual([]);
  });

  it("rejects an invalid bidTimeoutMs before any provider call", async () => {
    let calls = 0;
    const counting: ModelProvider = { ...createMockEmergenceProvider(), async generate(request: ModelRequest) {
      calls += 1;
      return createMockEmergenceProvider().generate(request);
    } };
    for (const bidTimeoutMs of [0, -5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      await expect(formSociety({ goal: "g", candidates: CANDIDATES, roles: ROLES, provider: counting, bidTimeoutMs }))
        .rejects.toThrow(/bidTimeoutMs must be a whole number of milliseconds from 1 to 2147483647/);
    }
    expect(calls).toBe(0);
  });
});
