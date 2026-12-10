/**
 * orchestrate-command.test.ts
 *
 * Falsifiable controls for the `omega orchestrate run` CLI driver (Phase 3C):
 *
 *   1. A `ready` orchestration input drives one dispatch→decide cycle, exits 0,
 *      and prints the decision record (with dissent if present).
 *   2. A `blocked`/`needs_review` input under `--check` exits non-zero (1) and
 *      does NOT dispatch (fail-closed guarantee).
 *   3. `--json` output is machine-parseable and contains the decision record.
 *   4. `help` exits 0.
 *   5. An unknown subcommand throws.
 *
 * Trace construction: the orchestration receipt is `"ready"` only for a
 * completed trace (merged progress events for every work item). We build a
 * valid ready trace using the @omega/core builders directly, then pass it via
 * --trace-json so the CLI receives a pre-built completed trace.
 *
 * Merge strategy: we use `"owner_integrates"` so `requiresReview` returns false
 * for work items without an explicit reviewer — this avoids the `review_missing`
 * blocker when no reviewer is assigned, making the receipt `"ready"` after merge.
 */

import { describe, expect, it } from "vitest";
import {
  createAgentEndpoint,
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationTrace,
} from "@omega/core";
import { orchestrateCommand } from "./orchestrate-command.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Capture stdout writes into a string. */
function cap() {
  let s = "";
  return {
    io: { stdout: { write: (c: string) => { s += c; return true; } } },
    get: () => s,
  };
}

// ---------------------------------------------------------------------------
// Deterministic timestamps
// ---------------------------------------------------------------------------

const T0 = "2026-06-12T00:00:00.000Z";
const T1 = "2026-06-12T00:01:00.000Z";
const T2 = "2026-06-12T00:02:00.000Z";
const T4 = "2026-06-12T00:04:00.000Z";

// ---------------------------------------------------------------------------
// Shared plan parameters (must be identical in both PLAN_INPUT_JSON and
// buildMinimalPlan so that the fingerprint — and thus planId — matches, making
// the pre-built trace valid for the plan the CLI reconstructs).
// ---------------------------------------------------------------------------

const SHARED_PLAN_PARAMS = {
  objective: "CLI orchestrate-command test — ready cycle.",
  createdAt: T0,
  participants: [
    { endpoint: { id: "agent:operator", kind: "human" as const, name: "Operator" }, role: "operator" as const, required: true },
    { endpoint: { id: "agent:worker", kind: "agent" as const, agentId: "worker", name: "Worker" }, role: "owner" as const, required: true },
  ],
  workItems: [
    {
      id: "item-alpha",
      title: "Alpha task",
      objective: "Do the alpha work.",
      ownerId: "agent:worker",
    },
  ],
  // "owner_integrates" → requiresReview returns false (no reviewer, no reviewer_gate)
  // so review_missing is never raised. The plan only blocks on commitment_open and
  // work_unfinished until the trace carries merged progress events.
  mergeStrategy: "owner_integrates" as const,
  // No consolidation requirement so the receipt is "ready" after merge without
  // learning consolidation evidence.
  learningLoop: { mode: "off" as const },
};

// ---------------------------------------------------------------------------
// Plan + trace fixtures
// ---------------------------------------------------------------------------

/**
 * Build the plan using @omega/core directly (same parameters as SHARED_PLAN_PARAMS).
 * The plan ID is deterministic from the plan fingerprint, so it matches the plan
 * the CLI reconstructs from PLAN_INPUT_JSON.
 */
function buildMinimalPlan() {
  const operator = createAgentEndpoint({ id: "agent:operator", kind: "human", name: "Operator" });
  const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker", name: "Worker" });

  return {
    operator,
    worker,
    plan: createAgentOrchestrationPlan({
      ...SHARED_PLAN_PARAMS,
      participants: [
        { endpoint: operator, role: "operator", required: true },
        { endpoint: worker, role: "owner", required: true },
      ],
    }),
  };
}

/**
 * Build a fully-completed interaction trace that produces a `"ready"` receipt.
 *
 * With mergeStrategy: "owner_integrates":
 *   - No review is required, so no reviewedById needed.
 *   - status: "merged" adds: task.completed + commitment.fulfilled + merge events.
 *   - After this, all facts are satisfied for the default phases MINUS review/integrate.
 *
 * The plan only includes "orient", "divide", "delegate" by default when no
 * phases are specified... wait, it includes all DEFAULT_PHASES. We need all
 * gates to pass. With "owner_integrates", review gate is not blocked.
 * But "integrate" gate checks facts.mergedWorkIds — "merged" status adds that.
 * "synchronize" gate needs completedWorkIds + no open commitments.
 * All these are satisfied by status: "merged".
 */
function buildReadyTrace(plan: ReturnType<typeof createAgentOrchestrationPlan>) {
  const base = createAgentOrchestrationTrace(plan);
  const progress = createAgentOrchestrationProgressEvents({
    plan,
    workItemId: "item-alpha",
    status: "merged",
    timestamp: T2,
    mergedById: "agent:operator",
  });
  return {
    ...base,
    events: [...base.events, ...progress],
    endedAt: T4,
  };
}

/**
 * The plan input shape as a plain JSON object, matching SHARED_PLAN_PARAMS
 * exactly so the CLI reconstructs the same plan ID as buildMinimalPlan().
 */
const PLAN_INPUT_JSON = {
  ...SHARED_PLAN_PARAMS,
  participants: SHARED_PLAN_PARAMS.participants.map((p) => ({
    endpoint: p.endpoint,
    role: p.role,
    required: p.required,
  })),
  learningLoop: { mode: "off" },
};

/**
 * A plan that will be `"blocked"` because it uses the default merge strategy
 * (reviewer_gate) without a reviewer and without a completed trace.
 *
 * We do NOT pass a completed trace — the base trace from the plan only has
 * delegation events, so commitment_open / work_unfinished / review_missing
 * issues all fire.
 */
const BLOCKED_PLAN_INPUT_JSON = {
  objective: "CLI orchestrate-command test — blocked cycle.",
  createdAt: T0,
  participants: [
    { endpoint: { id: "agent:operator", kind: "human", name: "Operator" }, role: "operator", required: true },
    { endpoint: { id: "agent:worker", kind: "agent", agentId: "worker", name: "Worker" }, role: "owner", required: true },
  ],
  workItems: [
    {
      id: "item-gamma",
      title: "Gamma task",
      objective: "Do the gamma work.",
      ownerId: "agent:worker",
    },
  ],
  // Default mergeStrategy = "reviewer_gate" + no trace → review_missing blocker.
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("orchestrateCommand", () => {
  /**
   * Control 1: a `ready` orchestration input (with completed trace) drives one
   * dispatch→decide cycle, exits 0, and prints the decision record.
   */
  it("ready input: exits 0, prints decision record via --json", async () => {
    const { plan } = buildMinimalPlan();
    const trace = buildReadyTrace(plan);

    const out = cap();
    const exitCode = await orchestrateCommand(
      [
        "run",
        "--plan-json", JSON.stringify(PLAN_INPUT_JSON),
        "--trace-json", JSON.stringify(trace),
        "--now", T1,
        "--json",
      ],
      out.io
    );

    expect(exitCode).toBe(0);

    const parsed = JSON.parse(out.get()) as Record<string, unknown>;
    expect(parsed["action"]).toBe("orchestrate.run");
    expect(parsed["status"]).toBe("dispatched");
    expect(parsed["receiptStatus"]).toBe("ready");

    // Decision record must be present.
    const decision = parsed["decision"] as Record<string, unknown> | null;
    expect(decision).not.toBeNull();
    expect(typeof decision?.["decisionId"]).toBe("string");
    expect(typeof decision?.["planId"]).toBe("string");
    expect(decision?.["receiptStatus"]).toBe("ready");

    // Fail-closed: no gate blockers on a ready receipt.
    expect(parsed["gateBlockers"]).toBeUndefined();
  });

  /**
   * Control 1 (human output): decision is printed without --json.
   */
  it("ready input: human-readable output contains decision and plan id", async () => {
    const { plan } = buildMinimalPlan();
    const trace = buildReadyTrace(plan);

    const out = cap();
    const exitCode = await orchestrateCommand(
      [
        "run",
        "--plan-json", JSON.stringify(PLAN_INPUT_JSON),
        "--trace-json", JSON.stringify(trace),
        "--now", T1,
      ],
      out.io
    );

    expect(exitCode).toBe(0);
    const text = out.get();
    expect(text).toContain("dispatched");
    expect(text).toContain("decision:");
    expect(text).toContain("plan:");
  });

  /**
   * Control 1 (--check on ready): --check exits 0 when cycle is dispatched.
   */
  it("ready input with --check: exits 0", async () => {
    const { plan } = buildMinimalPlan();
    const trace = buildReadyTrace(plan);

    const out = cap();
    const exitCode = await orchestrateCommand(
      [
        "run",
        "--plan-json", JSON.stringify(PLAN_INPUT_JSON),
        "--trace-json", JSON.stringify(trace),
        "--now", T1,
        "--check",
      ],
      out.io
    );

    expect(exitCode).toBe(0);
  });

  /**
   * Control 2: a `blocked` input under `--check` exits non-zero (1) and does
   * NOT dispatch (fail-closed guarantee).
   *
   * The blocked status: no completed trace passed, open commitments → blocked.
   * Decision must be absent (null) — proving no dispatch happened.
   */
  it("blocked input with --check: exits 1, no dispatch (fail-closed)", async () => {
    const out = cap();
    const exitCode = await orchestrateCommand(
      [
        "run",
        "--plan-json", JSON.stringify(BLOCKED_PLAN_INPUT_JSON),
        "--now", T1,
        "--check",
        "--json",
      ],
      out.io
    );

    // Fail-closed: must exit 1 when gated + --check.
    expect(exitCode).toBe(1);

    const parsed = JSON.parse(out.get()) as Record<string, unknown>;
    expect(parsed["action"]).toBe("orchestrate.run");
    // Cycle must be gated (not dispatched).
    expect(parsed["status"]).toBe("gated");
    // Decision must be absent — no dispatch happened.
    expect(parsed["decision"]).toBeNull();
    // Gate blockers must be populated.
    expect(Array.isArray(parsed["gateBlockers"])).toBe(true);
    expect((parsed["gateBlockers"] as unknown[]).length).toBeGreaterThan(0);
  });

  /**
   * Control 2 (without --check): blocked input exits 0 when --check is absent.
   */
  it("blocked input without --check: exits 0", async () => {
    const out = cap();
    const exitCode = await orchestrateCommand(
      [
        "run",
        "--plan-json", JSON.stringify(BLOCKED_PLAN_INPUT_JSON),
        "--now", T1,
        "--json",
      ],
      out.io
    );

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(out.get()) as Record<string, unknown>;
    expect(parsed["status"]).toBe("gated");
  });

  /**
   * Control 2 (human output for blocked): gated text is printed with blockers.
   */
  it("blocked input: human-readable output contains GATED and blockers", async () => {
    const out = cap();
    const exitCode = await orchestrateCommand(
      [
        "run",
        "--plan-json", JSON.stringify(BLOCKED_PLAN_INPUT_JSON),
        "--now", T1,
      ],
      out.io
    );

    expect(exitCode).toBe(0);
    const text = out.get();
    expect(text.toUpperCase()).toContain("GATED");
    expect(text).toContain("blocker:");
  });

  /**
   * Dissent carried: when dissentMemberIds are present in a society plan they
   * flow into the decision. This test verifies the field is always present
   * (empty array when no society is used).
   */
  it("ready input: decision carries dissentMemberIds (empty array when no society)", async () => {
    const { plan } = buildMinimalPlan();
    const trace = buildReadyTrace(plan);

    const out = cap();
    await orchestrateCommand(
      [
        "run",
        "--plan-json", JSON.stringify(PLAN_INPUT_JSON),
        "--trace-json", JSON.stringify(trace),
        "--now", T1,
        "--json",
      ],
      out.io
    );

    const parsed = JSON.parse(out.get()) as Record<string, unknown>;
    const decision = parsed["decision"] as Record<string, unknown> | null;
    expect(decision).not.toBeNull();
    expect(Array.isArray(decision?.["dissentMemberIds"])).toBe(true);
    expect(decision?.["dissentMemberIds"]).toHaveLength(0);
  });

  /**
   * help exits 0.
   */
  it("help exits 0 and prints usage", async () => {
    const out = cap();
    const exitCode = await orchestrateCommand(["help"], out.io);
    expect(exitCode).toBe(0);
    expect(out.get()).toContain("omega orchestrate run");
  });

  it("--help exits 0", async () => {
    const out = cap();
    const exitCode = await orchestrateCommand(["--help"], out.io);
    expect(exitCode).toBe(0);
  });

  /**
   * Unknown subcommand throws.
   */
  it("unknown subcommand throws", async () => {
    await expect(
      orchestrateCommand(["bogus-subcommand"], cap().io)
    ).rejects.toThrow("Unknown orchestrate subcommand");
  });

  /**
   * Missing plan source throws.
   */
  it("run without --plan or --plan-json throws", async () => {
    await expect(
      orchestrateCommand(["run", "--now", T1], cap().io)
    ).rejects.toThrow("--plan");
  });

  /**
   * Barrel access guard: confirm @omega/core exports the orchestration builders
   * consumed by both the command and these tests.
   */
  it("@omega/core barrel exports orchestration builders (barrel access guard)", () => {
    expect(typeof createAgentOrchestrationPlan).toBe("function");
    expect(typeof createAgentOrchestrationProgressEvents).toBe("function");
    expect(typeof createAgentOrchestrationTrace).toBe("function");
    expect(typeof createAgentEndpoint).toBe("function");
  });
});
