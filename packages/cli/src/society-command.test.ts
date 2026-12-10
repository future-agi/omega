import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type AgentTaskFitness, type SocietyAllocation, type SocietyCandidate, type SocietyRole } from "@omega/core";
import { societyCommand } from "./society-command.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Capture stdout/stderr writes into strings. */
function cap() {
  let out = "";
  let errOut = "";
  return {
    io: {
      stdout: { write: (c: string) => { out += c; return true as const; } },
      stderr: { write: (c: string) => { errOut += c; return true as const; } },
    },
    get: () => out,
    getErr: () => errOut,
  };
}

async function writeTmp(dir: string, name: string, content: unknown): Promise<string> {
  const p = path.join(dir, name);
  await writeFile(p, JSON.stringify(content), "utf8");
  return p;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Two agents, two task types — agent-b has a clear comparative advantage on "summarize". */
const FITNESS_SIGNALS: AgentTaskFitness[] = [
  { agentId: "agent-a", taskType: "classify",  successRate: 0.9, sampleSize: 10 },
  { agentId: "agent-b", taskType: "classify",  successRate: 0.5, sampleSize: 10 },
  { agentId: "agent-a", taskType: "summarize", successRate: 0.4, sampleSize: 10 },
  { agentId: "agent-b", taskType: "summarize", successRate: 0.95, sampleSize: 10 },
];

/** Current allocation assigns agent-b to classify and agent-a to summarize (suboptimal). */
const SUBOPTIMAL_ALLOCATION: SocietyAllocation = {
  assignments: [
    { taskType: "classify",  agentId: "agent-b" },
    { taskType: "summarize", agentId: "agent-a" },
  ],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("societyCommand", () => {
  let dir: string;

  // Each test uses its own tmpdir to avoid cross-test file conflicts.
  async function setup() {
    dir = await mkdtemp(path.join(tmpdir(), "omega-society-test-"));
  }

  // -------------------------------------------------------------------------
  // CONTROL 1: valid fitness file → proposal printed; exit 0
  // -------------------------------------------------------------------------
  it("valid fitness + suboptimal allocation → prints reassignment proposal and underperformers; exit 0", async () => {
    await setup();
    const fitnessPath = await writeTmp(dir, "fitness.json", FITNESS_SIGNALS);
    const allocPath   = await writeTmp(dir, "alloc.json",   SUBOPTIMAL_ALLOCATION);

    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", fitnessPath, "--current", allocPath],
      c.io
    );

    expect(code).toBe(0);
    const output = c.get();

    // Must name the proposal status explicitly
    expect(output).toContain("PROPOSAL ONLY, never auto-applied");

    // Reassignment: classify → agent-a has advantage
    expect(output).toContain("classify");
    expect(output).toContain("agent-a");

    // Reassignment: summarize → agent-b has advantage
    expect(output).toContain("summarize");
    expect(output).toContain("agent-b");

    // Underperformer: agent-a on summarize is below the default 0.4 threshold — disposition shown
    // (successRate 0.4 is NOT strictly < 0.4, so may not appear; agent-b on classify with 0.5
    //  is also above threshold; no underperformers expected at default settings)
    // We just ensure stderr is empty
    expect(c.getErr()).toBe("");
  });

  // -------------------------------------------------------------------------
  // CONTROL 1b: comparative-advantage assigns each task to its best agent
  // -------------------------------------------------------------------------
  it("assigns each task type to the comparative-advantage agent", async () => {
    await setup();
    const fitnessPath = await writeTmp(dir, "fitness.json", FITNESS_SIGNALS);
    const allocPath   = await writeTmp(dir, "alloc.json",   SUBOPTIMAL_ALLOCATION);

    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", fitnessPath, "--current", allocPath, "--json"],
      c.io
    );

    expect(code).toBe(0);
    const proposal = JSON.parse(c.get()) as {
      reassignments: Array<{ taskType: string; toAgentId: string; fitnessGain: number }>;
      underperformers: unknown[];
      applied: boolean;
      rollbackRef: string;
    };

    // applied must always be false — the core invariant
    expect(proposal.applied).toBe(false);

    // rollbackRef must be present and non-empty
    expect(typeof proposal.rollbackRef).toBe("string");
    expect(proposal.rollbackRef.length).toBeGreaterThan(0);

    // classify goes to agent-a (successRate 0.9 vs 0.5)
    const classifyReassignment = proposal.reassignments.find((r) => r.taskType === "classify");
    expect(classifyReassignment).toBeDefined();
    expect(classifyReassignment?.toAgentId).toBe("agent-a");
    expect(classifyReassignment?.fitnessGain).toBeGreaterThan(0);

    // summarize goes to agent-b (successRate 0.95 vs 0.4)
    const summarizeReassignment = proposal.reassignments.find((r) => r.taskType === "summarize");
    expect(summarizeReassignment).toBeDefined();
    expect(summarizeReassignment?.toAgentId).toBe("agent-b");
    expect(summarizeReassignment?.fitnessGain).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // CONTROL 2: missing fitness file → non-zero exit, clear error, no proposal
  // -------------------------------------------------------------------------
  it("missing fitness file → exit 2, error on stderr, no stdout output", async () => {
    await setup();
    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", path.join(dir, "nonexistent.json")],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/cannot read fitness file/i);
    expect(c.get()).toBe(""); // no proposal emitted
  });

  // -------------------------------------------------------------------------
  // CONTROL 2b: invalid (non-JSON) fitness file → non-zero exit, clear error
  // -------------------------------------------------------------------------
  it("invalid JSON fitness file → exit 2, error on stderr, no proposal", async () => {
    await setup();
    const badPath = path.join(dir, "bad.json");
    await writeFile(badPath, "{ not valid json {{", "utf8");

    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", badPath],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/not valid JSON/i);
    expect(c.get()).toBe("");
  });

  // -------------------------------------------------------------------------
  // CONTROL 2c: wrong-schema fitness file (not an array) → non-zero exit, clear error
  // -------------------------------------------------------------------------
  it("fitness file with wrong schema (not an array) → exit 2, clear schema error", async () => {
    await setup();
    const fitnessPath = await writeTmp(dir, "fitness.json", { wrong: "schema" });

    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", fitnessPath],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/AgentTaskFitness/);
    expect(c.get()).toBe("");
  });

  // -------------------------------------------------------------------------
  // CONTROL 3: proposal carries rollback ref + applied:false
  // -------------------------------------------------------------------------
  it("proposal is reversible — carries rollbackRef and applied:false", async () => {
    await setup();
    const fitnessPath = await writeTmp(dir, "fitness.json", FITNESS_SIGNALS);
    const allocPath   = await writeTmp(dir, "alloc.json",   SUBOPTIMAL_ALLOCATION);

    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", fitnessPath, "--current", allocPath, "--json"],
      c.io
    );

    expect(code).toBe(0);
    const proposal = JSON.parse(c.get()) as { applied: boolean; rollbackRef: string };

    expect(proposal.applied).toBe(false);
    // rollbackRef encodes the prior allocation hash so the caller can restore it
    expect(proposal.rollbackRef).toMatch(/^restore-allocation:\/\//);
  });

  // -------------------------------------------------------------------------
  // Edge: no --current flag → uses empty allocation (division_of_labor mode)
  // -------------------------------------------------------------------------
  it("no --current flag → uses empty allocation; reassignments use division_of_labor reason", async () => {
    await setup();
    const fitnessPath = await writeTmp(dir, "fitness.json", FITNESS_SIGNALS);

    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", fitnessPath, "--json"],
      c.io
    );

    expect(code).toBe(0);
    const proposal = JSON.parse(c.get()) as {
      reassignments: Array<{ reason: string }>;
      applied: boolean;
    };
    expect(proposal.applied).toBe(false);
    // All reassignments against an empty allocation are division_of_labor
    for (const r of proposal.reassignments) {
      expect(r.reason).toBe("division_of_labor");
    }
  });

  // -------------------------------------------------------------------------
  // Edge: underperformer detection — agent below threshold on their assigned task
  // -------------------------------------------------------------------------
  it("flags assigned underperformers (successRate below threshold) for retrain/retire", async () => {
    await setup();
    const fitness: AgentTaskFitness[] = [
      { agentId: "agent-x", taskType: "code-review", successRate: 0.15, sampleSize: 10 }, // retire candidate
      { agentId: "agent-y", taskType: "code-review", successRate: 0.85, sampleSize: 10 },
    ];
    const allocation: SocietyAllocation = {
      assignments: [{ taskType: "code-review", agentId: "agent-x" }],
    };

    const fitnessPath = await writeTmp(dir, "fitness.json", fitness);
    const allocPath   = await writeTmp(dir, "alloc.json",   allocation);

    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", fitnessPath, "--current", allocPath, "--json"],
      c.io
    );

    expect(code).toBe(0);
    const proposal = JSON.parse(c.get()) as {
      underperformers: Array<{ agentId: string; taskType: string; disposition: string }>;
      applied: boolean;
    };
    expect(proposal.applied).toBe(false);
    expect(proposal.underperformers.length).toBeGreaterThan(0);
    const u = proposal.underperformers[0]!;
    expect(u.agentId).toBe("agent-x");
    expect(u.taskType).toBe("code-review");
    // 0.15 < 0.4/2 = 0.2 → retire
    expect(u.disposition).toBe("retire");
  });

  // -------------------------------------------------------------------------
  // Edge: missing --fitness flag entirely → exit 2
  // -------------------------------------------------------------------------
  it("omitting --fitness flag entirely → exit 2, usage error", async () => {
    const c = cap();
    const code = await societyCommand(["optimize"], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/--fitness/);
    expect(c.get()).toBe("");
  });

  // -------------------------------------------------------------------------
  // Edge: unknown subcommand → exit 1
  // -------------------------------------------------------------------------
  it("unknown subcommand → exit 1", async () => {
    const c = cap();
    // `run` is a subcommand now (SURF-09); `rebalance` is not.
    const code = await societyCommand(["rebalance"], c.io);
    expect(code).toBe(1);
    expect(c.getErr()).toMatch(/unknown society subcommand/i);
  });

  // -------------------------------------------------------------------------
  // Edge: help flag → exit 0, usage text on stdout
  // -------------------------------------------------------------------------
  it("--help → exit 0, prints usage text", async () => {
    const c = cap();
    const code = await societyCommand(["--help"], c.io);
    expect(code).toBe(0);
    expect(c.get()).toMatch(/--fitness/);
  });

  // -------------------------------------------------------------------------
  // Edge: optimize subcommand still works unchanged (regression guard)
  // -------------------------------------------------------------------------
  it("optimize subcommand still works unchanged after form was added", async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), "omega-society-regression-"));
    const fitnessPath = await writeTmp(tmpDir, "fitness.json", FITNESS_SIGNALS);

    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", fitnessPath, "--json"],
      c.io
    );

    expect(code).toBe(0);
    const proposal = JSON.parse(c.get()) as { applied: boolean };
    expect(proposal.applied).toBe(false);
    expect(c.getErr()).toBe("");
  });

  // -------------------------------------------------------------------------
  // Edge: invalid current allocation file → exit 2, clear error
  // -------------------------------------------------------------------------
  it("invalid allocation file (wrong schema) → exit 2, clear error, no proposal", async () => {
    await setup();
    const fitnessPath = await writeTmp(dir, "fitness.json", FITNESS_SIGNALS);
    const badAllocPath = await writeTmp(dir, "alloc.json", [1, 2, 3]); // not a SocietyAllocation

    const c = cap();
    const code = await societyCommand(
      ["optimize", "--fitness", fitnessPath, "--current", badAllocPath],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/SocietyAllocation/);
    expect(c.get()).toBe("");
  });
});

// =============================================================================
// society form tests
// =============================================================================

/** Roster of two candidates with distinct capabilities for clear test assertions. */
const ROSTER_CANDIDATES: SocietyCandidate[] = [
  {
    id: "agent:planner",
    name: "Planner Agent",
    capabilities: "strategic planning coordination roadmap scheduling milestone",
  },
  {
    id: "agent:coder",
    name: "Coder Agent",
    capabilities: "coding implementation debugging typescript testing software",
  },
];

/** Roles where each candidate has an obvious fit via keyword overlap. */
const FORM_ROLES: SocietyRole[] = [
  {
    name: "coordinator",
    description: "strategic planning coordination roadmap",
    required: true,
  },
  {
    name: "engineer",
    description: "coding implementation debugging software",
    required: true,
  },
];

describe("societyCommand — form subcommand", () => {
  let dir: string;

  async function setup() {
    dir = await mkdtemp(path.join(tmpdir(), "omega-society-form-test-"));
  }

  // -------------------------------------------------------------------------
  // FALSIFIABLE CONTROL 1: valid goal + roster → emergent assignments printed; exit 0
  // -------------------------------------------------------------------------
  it("valid goal + roster + roles → prints emergent role assignments and status formed; exit 0", async () => {
    await setup();
    const rosterPath = await writeTmp(dir, "roster.json", ROSTER_CANDIDATES);
    const rolesPath  = await writeTmp(dir, "roles.json",  FORM_ROLES);

    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "Build a resilient distributed system", "--roster", rosterPath, "--roles", rolesPath],
      c.io
    );

    expect(code).toBe(0);
    const output = c.get();

    // Protocol header present
    expect(output).toContain("Society Formation Plan");
    expect(output).toContain("omega-society-emergence/v1");

    // Status must be "formed"
    expect(output).toContain("Status         : formed");

    // Both roles should appear in assignments
    expect(output).toContain("coordinator");
    expect(output).toContain("engineer");

    // Candidates should appear
    expect(output).toContain("Planner Agent");
    expect(output).toContain("Coder Agent");

    expect(c.getErr()).toBe("");
  });

  // -------------------------------------------------------------------------
  // FALSIFIABLE CONTROL 1b: highest-fit candidate wins each role (JSON mode)
  // -------------------------------------------------------------------------
  it("highest-fit candidate wins each role — Planner wins coordinator, Coder wins engineer", async () => {
    await setup();
    const rosterPath = await writeTmp(dir, "roster.json", ROSTER_CANDIDATES);
    const rolesPath  = await writeTmp(dir, "roles.json",  FORM_ROLES);

    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "Build a resilient system", "--roster", rosterPath, "--roles", rolesPath, "--json"],
      c.io
    );

    expect(code).toBe(0);

    const plan = JSON.parse(c.get()) as {
      status: string;
      assignments: Array<{ roleName: string; candidateId: string; fitScore: number }>;
      bids: unknown[];
      protocol: string;
    };

    expect(plan.status).toBe("formed");
    expect(plan.protocol).toBe("omega-society-emergence/v1");

    // coordinator role → Planner Agent has keyword overlap with "strategic planning coordination roadmap"
    const coordinator = plan.assignments.find((a) => a.roleName === "coordinator");
    expect(coordinator).toBeDefined();
    expect(coordinator?.candidateId).toBe("agent:planner");
    expect(coordinator?.fitScore).toBeGreaterThan(0);

    // engineer role → Coder Agent has keyword overlap with "coding implementation debugging software"
    const engineer = plan.assignments.find((a) => a.roleName === "engineer");
    expect(engineer).toBeDefined();
    expect(engineer?.candidateId).toBe("agent:coder");
    expect(engineer?.fitScore).toBeGreaterThan(0);

    // bids: 2 candidates × 2 roles = 4 bids
    expect(plan.bids.length).toBe(4);

    expect(c.getErr()).toBe("");
  });

  // -------------------------------------------------------------------------
  // FALSIFIABLE CONTROL 2: missing roster → non-zero exit, fail-closed
  // -------------------------------------------------------------------------
  it("missing roster file → exit 2, error on stderr, no plan on stdout", async () => {
    await setup();
    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "Some goal", "--roster", path.join(dir, "nonexistent.json")],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/cannot read roster file/i);
    expect(c.get()).toBe("");
  });

  // -------------------------------------------------------------------------
  // FALSIFIABLE CONTROL 2b: invalid JSON roster → exit 2, fail-closed
  // -------------------------------------------------------------------------
  it("invalid JSON roster file → exit 2, error on stderr, no plan on stdout", async () => {
    await setup();
    const badPath = path.join(dir, "bad-roster.json");
    await writeFile(badPath, "{ not valid json {{", "utf8");

    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "Some goal", "--roster", badPath],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/not valid JSON/i);
    expect(c.get()).toBe("");
  });

  // -------------------------------------------------------------------------
  // FALSIFIABLE CONTROL 2c: wrong-schema roster (not an array) → exit 2
  // -------------------------------------------------------------------------
  it("wrong-schema roster (not an array) → exit 2, clear schema error", async () => {
    await setup();
    const badRosterPath = await writeTmp(dir, "roster.json", { wrong: "schema" });

    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "Some goal", "--roster", badRosterPath],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/SocietyCandidate/);
    expect(c.get()).toBe("");
  });

  // -------------------------------------------------------------------------
  // FALSIFIABLE CONTROL 2d: empty roster array → exit 2, fail-closed
  // -------------------------------------------------------------------------
  it("empty roster array → exit 2, clear error, no plan", async () => {
    await setup();
    const emptyRosterPath = await writeTmp(dir, "roster.json", []);

    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "Some goal", "--roster", emptyRosterPath],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/empty/i);
    expect(c.get()).toBe("");
  });

  // -------------------------------------------------------------------------
  // Edge: blocked plan (empty roles from file, but roster present) → exit 0 with blocked status
  // The blocked plan is printed (not silently swallowed) so the caller can inspect it.
  // -------------------------------------------------------------------------
  it("blocked plan (empty roles file) → exit 0, blocked status printed", async () => {
    await setup();
    const rosterPath    = await writeTmp(dir, "roster.json", ROSTER_CANDIDATES);
    const emptyRolesPath = await writeTmp(dir, "roles.json", []);

    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "Some goal", "--roster", rosterPath, "--roles", emptyRolesPath, "--json"],
      c.io
    );

    // exit 0: a blocked plan is not a usage error; caller inspects the plan
    expect(code).toBe(0);

    const plan = JSON.parse(c.get()) as { status: string; blockedReason?: string };
    expect(plan.status).toBe("blocked");
    expect(typeof plan.blockedReason).toBe("string");
    expect(c.getErr()).toBe("");
  });

  // -------------------------------------------------------------------------
  // EMG-01: omitting --roles → the fixed researcher / implementer / critic set a society without a model uses,
  // and the output says so (this command calls no model, so it cannot propose roles from the goal)
  // -------------------------------------------------------------------------
  it("EMG-01 no --roles flag → the fixed researcher, implementer and critic roles, and the output says no model chose them; exit 0", async () => {
    await setup();
    const rosterPath = await writeTmp(dir, "roster.json", ROSTER_CANDIDATES);

    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "General work", "--roster", rosterPath, "--json"],
      c.io
    );

    expect(code).toBe(0);
    const plan = JSON.parse(c.get()) as { status: string; roleSource: string; assignments: Array<{ roleName: string }> };
    expect(plan.status).toBe("formed");
    expect(plan.roleSource).toBe("fixed");
    expect(plan.assignments.map((a) => a.roleName).sort()).toEqual(["critic", "implementer", "researcher"]);
    expect(c.getErr()).toBe("");

    const text = cap();
    expect(await societyCommand(["form", "--goal", "General work", "--roster", rosterPath], text.io)).toBe(0);
    expect(text.get()).toContain("Roles from     : the fixed set (researcher, implementer, critic): no model in this command");

    const help = cap();
    expect(await societyCommand(["form", "--help"], help.io)).toBe(0);
    expect(help.get()).toContain("When omitted, the fixed researcher, implementer and critic roles are used:");
    expect(help.get()).not.toContain("'member'");
  });

  it("S6 zero-fit refusal remains explicit when the caller requests the unmatched member role", async () => {
    await setup();
    const rosterPath = await writeTmp(dir, "roster.json", ROSTER_CANDIDATES);
    const rolesPath = await writeTmp(dir, "member-role.json", [{ name: "member", description: "General member of the society", required: true }]);
    const c = cap();
    expect(await societyCommand(["form", "--goal", "General work", "--roster", rosterPath, "--roles", rolesPath, "--json"], c.io)).toBe(2);
    const plan = JSON.parse(c.get()) as { status: string; unformedReason: string; assignments: Array<{ roleName: string; fitScore: number }> };
    expect(plan.status).toBe("unformed");
    expect(plan.unformedReason).toMatch(/^best fit 0: no candidate fits any role/);
    expect(plan.assignments.map((a) => [a.roleName, a.fitScore])).toEqual([["member", 0]]);
    expect(c.getErr()).toBe("");
  });

  // -------------------------------------------------------------------------
  // Edge: missing --goal → exit 2, usage error
  // -------------------------------------------------------------------------
  it("missing --goal flag → exit 2, usage error on stderr", async () => {
    await setup();
    const rosterPath = await writeTmp(dir, "roster.json", ROSTER_CANDIDATES);

    const c = cap();
    const code = await societyCommand(
      ["form", "--roster", rosterPath],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/--goal/);
    expect(c.get()).toBe("");
  });

  // -------------------------------------------------------------------------
  // Edge: missing --roster flag → exit 2, usage error
  // -------------------------------------------------------------------------
  it("missing --roster flag → exit 2, usage error on stderr", async () => {
    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "Some goal"],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/--roster/);
    expect(c.get()).toBe("");
  });

  // -------------------------------------------------------------------------
  // Edge: form --help → exit 0, form usage text on stdout
  // -------------------------------------------------------------------------
  it("form --help → exit 0, form usage text on stdout", async () => {
    const c = cap();
    const code = await societyCommand(["form", "--help"], c.io);
    expect(code).toBe(0);
    expect(c.get()).toMatch(/--roster/);
    expect(c.get()).toMatch(/--goal/);
  });

  // -------------------------------------------------------------------------
  // Edge: invalid roles file (wrong schema) → exit 2
  // -------------------------------------------------------------------------
  it("wrong-schema roles file → exit 2, clear schema error", async () => {
    await setup();
    const rosterPath  = await writeTmp(dir, "roster.json", ROSTER_CANDIDATES);
    const badRolesPath = await writeTmp(dir, "roles.json", { not: "an array" });

    const c = cap();
    const code = await societyCommand(
      ["form", "--goal", "Some goal", "--roster", rosterPath, "--roles", badRolesPath],
      c.io
    );

    expect(code).toBe(2);
    expect(c.getErr()).toMatch(/SocietyRole/);
    expect(c.get()).toBe("");
  });
});
