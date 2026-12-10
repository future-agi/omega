import { describe, expect, it } from "vitest";
import {
  OMEGA_SOCIETY_LLM_EMERGENCE_PROTOCOL,
  createFakeBiddingModel,
  formSocietyWithModel,
  type RoleBid,
  type RoleBidContext,
  type RoleBiddingModel,
} from "./society-llm-emergence.js";
import { OMEGA_SOCIETY_EMERGENCE_PROTOCOL, type SocietyCandidate, type SocietyRole } from "./society-emergence.js";
import { runSociety } from "./society-runtime.js";
import { createMockDecompositionProvider } from "./society-tree.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const GOAL = "Ship a reliable data pipeline with monitoring";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent:alice", name: "Alice", capabilities: "planning coordination" },
  { id: "agent:bob", name: "Bob", capabilities: "data engineering" },
  { id: "agent:carol", name: "Carol", capabilities: "observability monitoring" },
];

const ROLES: readonly SocietyRole[] = [
  { name: "coordinator", description: "drive the plan", required: true },
  { name: "builder", description: "build the pipeline", required: true },
];

const FIXED = { planId: "plan_fixed", createdAt: "2026-06-14T00:00:00.000Z" } as const;

// ---------------------------------------------------------------------------
// Positive: the candidate the fake model scores HIGH for a role wins that role.
// ---------------------------------------------------------------------------

describe("formSocietyWithModel — model-driven assignment", () => {
  it("assigns the role to the candidate the model scores highest (not the low-scored one)", async () => {
    // Bob is scored highest for coordinator (90) over Alice (10); Alice highest for builder.
    const model = createFakeBiddingModel({
      scores: {
        "coordinator::agent:alice": 10,
        "coordinator::agent:bob": 90,
        "coordinator::agent:carol": 5,
        "builder::agent:alice": 88,
        "builder::agent:bob": 20,
        "builder::agent:carol": 15,
      },
    });

    const result = await formSocietyWithModel({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      model,
      ...FIXED,
    });

    expect(result.protocol).toBe(OMEGA_SOCIETY_LLM_EMERGENCE_PROTOCOL);
    expect(result.plan.protocol).toBe(OMEGA_SOCIETY_EMERGENCE_PROTOCOL);
    expect(result.plan.status).toBe("formed");

    const coordinator = result.plan.assignments.find((a) => a.roleName === "coordinator");
    const builder = result.plan.assignments.find((a) => a.roleName === "builder");

    // FALSIFIABLE: the high-scored candidate must win — assert the actual ids + scores.
    expect(coordinator?.candidateId).toBe("agent:bob");
    expect(coordinator?.fitScore).toBe(90);
    expect(builder?.candidateId).toBe("agent:alice");
    expect(builder?.fitScore).toBe(88);

    // The market was driven entirely by model bids: 3 candidates × 2 roles = 6.
    expect(result.bidsRequested).toBe(6);
    expect(result.bidsReturned).toBe(6);
  });

  it("flips the winner when the score table flips — proves the assignment tracks the model, not config", async () => {
    // Now Alice is the high coordinator (95) and Bob the low one (12).
    const model = createFakeBiddingModel({
      scores: {
        "coordinator::agent:alice": 95,
        "coordinator::agent:bob": 12,
        "builder::agent:bob": 80,
        "builder::agent:alice": 30,
      },
      defaultScore: 1,
    });

    const result = await formSocietyWithModel({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      model,
      ...FIXED,
    });

    expect(result.plan.status).toBe("formed");
    const coordinator = result.plan.assignments.find((a) => a.roleName === "coordinator");
    const builder = result.plan.assignments.find((a) => a.roleName === "builder");
    expect(coordinator?.candidateId).toBe("agent:alice");
    expect(coordinator?.fitScore).toBe(95);
    expect(builder?.candidateId).toBe("agent:bob");
    expect(builder?.fitScore).toBe(80);
  });
});

// ---------------------------------------------------------------------------
// Negative: a model that abstains / errors on EVERY candidate for a required role
// fails closed — no fabricated assignment.
// ---------------------------------------------------------------------------

describe("formSocietyWithModel — fail closed", () => {
  it("blocks when the model abstains on every candidate for a required role", async () => {
    const model = createFakeBiddingModel({
      scores: {
        "builder::agent:alice": 70,
        "builder::agent:bob": 60,
        "builder::agent:carol": 50,
      },
      // Abstain on coordinator for all candidates → no valid bid for a required role.
      abstain: [
        "coordinator::agent:alice",
        "coordinator::agent:bob",
        "coordinator::agent:carol",
      ],
    });

    const result = await formSocietyWithModel({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      model,
      ...FIXED,
    });

    expect(result.plan.status).toBe("blocked");
    expect(result.plan.blockedReason).toContain("coordinator");
    // No fabricated assignment for the unfilled required role.
    expect(result.plan.assignments.find((a) => a.roleName === "coordinator")).toBeUndefined();
    // The model returned bids only for the builder role (3 of 6 requested).
    expect(result.bidsRequested).toBe(6);
    expect(result.bidsReturned).toBe(3);
  });

  it("blocks when the model throws on every candidate for a required role", async () => {
    const model = createFakeBiddingModel({
      scores: { "coordinator::agent:alice": 40, "coordinator::agent:bob": 30, "coordinator::agent:carol": 20 },
      error: ["builder::agent:alice", "builder::agent:bob", "builder::agent:carol"],
    });

    const result = await formSocietyWithModel({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      model,
      ...FIXED,
    });

    expect(result.plan.status).toBe("blocked");
    expect(result.plan.blockedReason).toContain("builder");
    expect(result.plan.assignments.find((a) => a.roleName === "builder")).toBeUndefined();
  });

  it("proceeds when SOME candidates fail but at least one valid bid remains for the required role", async () => {
    // Only Carol is scored for coordinator; Alice & Bob abstain. The role is still filled by Carol.
    const model = createFakeBiddingModel({
      scores: {
        "coordinator::agent:carol": 77,
        "builder::agent:alice": 65,
        "builder::agent:bob": 64,
        "builder::agent:carol": 10,
      },
      abstain: ["coordinator::agent:alice", "coordinator::agent:bob"],
    });

    const result = await formSocietyWithModel({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      model,
      ...FIXED,
    });

    expect(result.plan.status).toBe("formed");
    const coordinator = result.plan.assignments.find((a) => a.roleName === "coordinator");
    expect(coordinator?.candidateId).toBe("agent:carol");
    expect(coordinator?.fitScore).toBe(77);
  });

  it("blocks on an empty roster without ever invoking the model", async () => {
    let invoked = 0;
    const model: RoleBiddingModel = (_ctx: RoleBidContext): RoleBid => {
      invoked += 1;
      return { fitScore: 50, rationale: "n/a" };
    };

    const result = await formSocietyWithModel({
      goal: GOAL,
      candidates: [],
      roles: ROLES,
      model,
      ...FIXED,
    });

    expect(result.plan.status).toBe("blocked");
    expect(result.plan.blockedReason).toContain("empty_roster");
    expect(invoked).toBe(0);
    expect(result.bidsRequested).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Determinism: same fake model + same input ⇒ identical society.
// ---------------------------------------------------------------------------

describe("formSocietyWithModel — determinism", () => {
  it("produces an identical plan across repeated runs with the same deterministic model", async () => {
    const buildModel = (): RoleBiddingModel =>
      createFakeBiddingModel({
        scores: {
          "coordinator::agent:alice": 33,
          "coordinator::agent:bob": 81,
          "coordinator::agent:carol": 7,
          "builder::agent:alice": 22,
          "builder::agent:bob": 44,
          "builder::agent:carol": 91,
        },
      });

    const first = await formSocietyWithModel({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      model: buildModel(),
      ...FIXED,
    });
    const second = await formSocietyWithModel({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      model: buildModel(),
      ...FIXED,
    });

    expect(second.plan).toEqual(first.plan);
    // Spot-check the actual assignment, not just structural equality.
    expect(first.plan.assignments.find((a) => a.roleName === "coordinator")?.candidateId).toBe("agent:bob");
    expect(first.plan.assignments.find((a) => a.roleName === "builder")?.candidateId).toBe("agent:carol");
  });

  it("breaks ties by roster order deterministically (first-listed candidate wins equal scores)", async () => {
    const model = createFakeBiddingModel({
      // Alice and Bob tie at 50 for coordinator; Alice is listed first → Alice wins.
      scores: {
        "coordinator::agent:alice": 50,
        "coordinator::agent:bob": 50,
        "coordinator::agent:carol": 10,
        "builder::agent:bob": 60,
        "builder::agent:alice": 1,
        "builder::agent:carol": 1,
      },
    });

    const result = await formSocietyWithModel({
      goal: GOAL,
      candidates: CANDIDATES,
      roles: ROLES,
      model,
      ...FIXED,
    });

    expect(result.plan.assignments.find((a) => a.roleName === "coordinator")?.candidateId).toBe("agent:alice");
  });
});

// ---------------------------------------------------------------------------
// Bid timeout: a hanging bidder is cut off at the configured bound.
// ---------------------------------------------------------------------------

describe("formSocietyWithModel — bidTimeoutMs", () => {
  it("fails a never-resolving bid after bidTimeoutMs instead of the 60 s default", async () => {
    const hanging: RoleBiddingModel = () => new Promise<RoleBid>(() => {});
    const started = Date.now();
    const result = await formSocietyWithModel({
      goal: GOAL,
      candidates: CANDIDATES.slice(0, 1),
      roles: ROLES.slice(0, 1),
      model: hanging,
      bidTimeoutMs: 20,
      ...FIXED,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.plan.bids).toHaveLength(1);
    expect(result.plan.bids[0]!.providerOk).toBe(false);
    expect(result.plan.status).toBe("blocked");
  }, 10_000);
});

describe("formSocietyWithModel — minimumFitScore", () => {
  const optional: readonly SocietyRole[] = [
    { name: "coordinator", description: "drive the plan", required: true },
    { name: "auditor", description: "audit the books", required: false },
  ];
  // Everyone scores 0 for auditor; Alice fits coordinator.
  const model = createFakeBiddingModel({ scores: { "coordinator::agent:alice": 80 }, defaultScore: 0 });

  it("fills a role every candidate scored 0 when unset (default unchanged)", async () => {
    const result = await formSocietyWithModel({ goal: GOAL, candidates: CANDIDATES, roles: optional, model, ...FIXED });
    expect(result.plan.assignments.map((assignment) => [assignment.roleName, assignment.fitScore]))
      .toEqual([["coordinator", 80], ["auditor", 0]]);
  });

  it("leaves an optional role unfilled when no bid reaches minimumFitScore", async () => {
    const result = await formSocietyWithModel({ goal: GOAL, candidates: CANDIDATES, roles: optional, model, minimumFitScore: 1, ...FIXED });
    expect(result.plan.status).toBe("formed");
    expect(result.plan.assignments.map((assignment) => assignment.roleName)).toEqual(["coordinator"]);
  });

  it("blocks formation when a required role has no bid at minimumFitScore", async () => {
    const result = await formSocietyWithModel({ goal: GOAL, candidates: CANDIDATES,
      roles: optional.map((role) => ({ ...role, required: true })), model, minimumFitScore: 1, ...FIXED });
    expect(result.plan.status).toBe("blocked");
    expect(result.plan.blockedReason).toBe("no_fit_for_required_role:auditor");
  });

  it("rejects a minimumFitScore outside 0-100", async () => {
    await expect(formSocietyWithModel({ goal: GOAL, candidates: CANDIDATES, roles: optional, model, minimumFitScore: 101, ...FIXED }))
      .rejects.toThrow(RangeError);
  });
});

describe("runSociety — roleMinimumFitScore", () => {
  it("forms the society without a role nobody fits", async () => {
    const roles: readonly SocietyRole[] = [
      { name: "researcher", description: "research explore sources", required: true },
      { name: "astronaut", description: "pilot orbital spacecraft", required: false },
    ];
    const candidates = [{ id: "ana", name: "Ana", capabilities: "research explore sources" }];
    const run = (roleMinimumFitScore?: number) => runSociety(GOAL, candidates, {}, {
      roles, maxPeerRounds: 0, workerExecutor: async () => "done",
      decompositionProvider: createMockDecompositionProvider([{ id: "s1", objective: "Research", role: "explore", dependsOn: [], successCriterion: "done" }]),
      ...(roleMinimumFitScore !== undefined ? { roleMinimumFitScore } : {}),
    });
    const seats = async (score?: number) => ((await run(score)).trace.events.find((event) => event.kind === "agent.society.formed")
      ?.society?.members ?? []).map((member) => member.role);
    expect(await seats()).toEqual(["researcher", "astronaut"]);
    expect(await seats(1)).toEqual(["researcher"]);
  });
});

describe("formation with no role filled", () => {
  const allOptional: readonly SocietyRole[] = [
    { name: "auditor", description: "audit the books", required: false },
    { name: "astronaut", description: "pilot orbital spacecraft", required: false },
  ];
  const nobodyFits = createFakeBiddingModel({ scores: {}, defaultScore: 0 });

  it("blocks with no_fit_for_any_role when minimumFitScore leaves every role empty", async () => {
    const result = await formSocietyWithModel({ goal: GOAL, candidates: CANDIDATES, roles: allOptional, model: nobodyFits, minimumFitScore: 1, ...FIXED });
    expect(result.plan.status).toBe("blocked");
    expect(result.plan.blockedReason).toBe("no_fit_for_any_role");
    expect(result.plan.assignments).toEqual([]);
  });

  it("runSociety refuses with that named reason instead of a mailbox error", async () => {
    const candidates = [{ id: "ana", name: "Ana", capabilities: "research explore sources" }];
    await expect(runSociety(GOAL, candidates, {}, {
      roles: allOptional, roleMinimumFitScore: 50, maxPeerRounds: 0, workerExecutor: async () => "done",
      decompositionProvider: createMockDecompositionProvider([{ id: "s1", objective: "Research", role: "explore", dependsOn: [], successCriterion: "done" }]),
    })).rejects.toThrow(/formSociety blocked — no_fit_for_any_role/);
  });
});

describe("bid timeout validation", () => {
  const roles: readonly SocietyRole[] = [{ name: "coordinator", description: "drive the plan", required: true }];
  const model = createFakeBiddingModel({ scores: {}, defaultScore: 50 });
  const invalid = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648];

  it("formSocietyWithModel rejects a bidTimeoutMs that is not a whole number of ms from 1 to 2147483647", async () => {
    for (const bidTimeoutMs of invalid) {
      await expect(formSocietyWithModel({ goal: GOAL, candidates: CANDIDATES, roles, model, bidTimeoutMs, ...FIXED }))
        .rejects.toThrow(RangeError);
    }
    const ok = await formSocietyWithModel({ goal: GOAL, candidates: CANDIDATES, roles, model, bidTimeoutMs: 2_147_483_647, ...FIXED });
    expect(ok.plan.status).toBe("formed");
  });

  it("runSociety rejects an invalid roleBiddingTimeoutMs before any bid", async () => {
    let bids = 0;
    const counting = createFakeBiddingModel({ scores: {}, defaultScore: 50 });
    const countingModel: typeof counting = (context) => { bids += 1; return counting(context); };
    for (const roleBiddingTimeoutMs of invalid) {
      await expect(runSociety(GOAL, CANDIDATES, {}, { roles, roleBiddingModel: countingModel, roleBiddingTimeoutMs, placeholderWorkers: true }))
        .rejects.toThrow(/roleBiddingTimeoutMs|bidTimeoutMs/);
    }
    expect(bids).toBe(0);
  });
});
