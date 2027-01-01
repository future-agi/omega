import { describe, expect, it } from "vitest";
import {
  activeGoalSnapshotFromCheckpoint,
  checkpointFromActiveGoalSnapshot,
  CHAT_GOAL_CHECKPOINT_PROTOCOL,
  formatGoalExitLine,
  formatGoalReopenSummary,
  isResumableGoalCheckpoint,
  parseSessionGoalState,
  serializeSessionGoalState,
  summarizeGoalReply,
  type PersistedSessionGoalState,
} from "./goal-checkpoint.js";

describe("goal-checkpoint", () => {
  it("round-trips passive goal, side notes, and long-horizon checkpoint metadata cleanly", () => {
    const state: PersistedSessionGoalState = {
      protocol: CHAT_GOAL_CHECKPOINT_PROTOCOL,
      passiveGoal: "Migrate all 40 checkout pages to the new cart API",
      sideNotes: ["never touch prices.js", "keep all existing URL routes"],
      loop: {
        objective: "move all 40 pages to the new cart",
        budget: { maxIterations: 50 },
        iterationsCompleted: 12,
        tokensSpent: 145_000,
        status: "paused",
        stopReason: "interrupted",
        startedAt: "2026-12-27T22:38:00.000Z",
        updatedAt: "2026-12-28T03:12:00.000Z",
        completedWork: "Migrated 23 of 40 pages and updated cart tests.",
        remainingWork: "17 pages remaining in src/pages.",
        filesChanged: ["src/pages/page1.js", "src/pages/page2.js", "src/cart.js", "src/test.js"],
        stepsCompleted: 412,
      },
    };

    const serialized = serializeSessionGoalState(state);
    expect(serialized).not.toBeNull();
    const restored = parseSessionGoalState(JSON.parse(JSON.stringify(serialized)));
    expect(restored).toEqual(state);
    expect(isResumableGoalCheckpoint(restored?.loop)).toBe(true);
  });

  it("preserves full 500+ character goals and rules verbatim on disk without truncating trailing instructions", () => {
    const longObjective =
      "Migrate every single checkout, billing, subscription, invoice, receipt, refund, tax-calculation, shipping-estimator, promo-code, gift-card, wallet, saved-cards, address-book, and order-history page across packages/web and packages/mobile to the v2 cart API, keeping backwards-compatible telemetry events, zero regression in accessibility roles, full snapshot coverage, and passing end-to-end integration tests across all 40 routes. CRITICAL SAFETY CONSTRAINT: DO NOT deploy to production.";
    const longRule =
      "Never alter legacy pricing tables, tax brackets, currency rounding rules, or webhook signature checks anywhere in packages/billing, packages/payments, or packages/checkout regardless of lint suggestions, and verify every modified file with strict unit tests before moving on — DO NOT push or deploy.";
    expect(longObjective.length).toBeGreaterThan(450);
    expect(longRule.length).toBeGreaterThan(280);

    const state: PersistedSessionGoalState = {
      protocol: CHAT_GOAL_CHECKPOINT_PROTOCOL,
      passiveGoal: longObjective,
      sideNotes: [longRule],
      loop: {
        objective: longObjective,
        budget: {},
        iterationsCompleted: 4,
        tokensSpent: 50_000,
        status: "paused",
        stopReason: "stopped",
        updatedAt: "2026-12-28T03:12:00.000Z",
      },
    };

    const serialized = serializeSessionGoalState(state);
    const restored = parseSessionGoalState(JSON.parse(JSON.stringify(serialized)));
    expect(restored?.passiveGoal).toBe(longObjective);
    expect(restored?.passiveGoal).toContain("DO NOT deploy to production.");
    expect(restored?.loop?.objective).toBe(longObjective);
    expect(restored?.loop?.objective).toContain("DO NOT deploy to production.");
    expect(restored?.sideNotes?.[0]).toBe(longRule);
    expect(restored?.sideNotes?.[0]).toContain("DO NOT push or deploy.");

    // Display summary truncates cleanly for readability while stored state remains full.
    const summary = formatGoalReopenSummary(restored);
    expect(summary).toContain("Goal: Migrate every single checkout");
    expect(summary).toContain("…");
    expect(summary).toContain("Continue where you left off: run /goal resume or /continue.");
    expect(summary).not.toContain("press Enter");
  });

  it("renders a crisp reopen summary with goal, progress, completed vs remaining, rules, and accurate continuation hint", () => {
    const summary = formatGoalReopenSummary({
      protocol: CHAT_GOAL_CHECKPOINT_PROTOCOL,
      sideNotes: ["never touch prices.js"],
      loop: {
        objective: "move all 40 pages to the new cart",
        budget: {},
        iterationsCompleted: 3,
        tokensSpent: 80_000,
        status: "paused",
        stopReason: "interrupted",
        updatedAt: "2026-12-28T03:12:00.000Z",
        completedWork: "Migrated 23 of 40 pages.",
        remainingWork: "17 pages left to migrate.",
        filesChanged: ["src/a.js", "src/b.js", "src/c.js", "src/d.js"],
        stepsCompleted: 54,
      },
    });

    expect(summary).toContain("Goal: move all 40 pages to the new cart");
    expect(summary).toContain(
      "Progress: Paused after 3 rounds · 54 steps · 4 files changed (src/a.js, src/b.js, src/c.js and 1 more)",
    );
    expect(summary).toContain("Completed: Migrated 23 of 40 pages.");
    expect(summary).toContain("Remaining: 17 pages left to migrate.");
    expect(summary).toContain("Rules kept: never touch prices.js");
    expect(summary).toContain("Continue where you left off: run /goal resume or /continue.");
    expect(summary).not.toContain("press Enter");
  });

  it("omits continuation prompt for completed overnight runs and when open in another window", () => {
    const doneSummary = formatGoalReopenSummary({
      protocol: CHAT_GOAL_CHECKPOINT_PROTOCOL,
      loop: {
        objective: "move all 40 pages to the new cart",
        budget: {},
        iterationsCompleted: 8,
        tokensSpent: 200_000,
        status: "completed",
        stopReason: "objective-met",
        updatedAt: "2026-12-28T06:41:00.000Z",
        completedWork: "All 40 pages migrated and tests pass.",
        filesChanged: ["src/cart.js"],
        stepsCompleted: 120,
      },
    });
    expect(doneSummary).toContain("Done after 8 rounds");
    expect(doneSummary).not.toContain("Continue where you left off");
    expect(doneSummary).not.toContain("Remaining:");

    const elsewhere = formatGoalReopenSummary(
      {
        protocol: CHAT_GOAL_CHECKPOINT_PROTOCOL,
        loop: {
          objective: "refactor parser",
          budget: {},
          iterationsCompleted: 1,
          tokensSpent: 10_000,
          status: "paused",
          stopReason: "interrupted",
          updatedAt: "2026-12-28T03:12:00.000Z",
        },
      },
      { isOpenElsewhere: true },
    );
    expect(elsewhere).toContain("Goal: refactor parser");
    expect(elsewhere).not.toContain("Continue where you left off");
  });

  it("strips internal goal sentinels from reply summaries and formats exit reminders cleanly", () => {
    expect(summarizeGoalReply("Updated 10 pages cleanly.\n\n[[goal-met]]")).toBe(
      "Updated 10 pages cleanly.",
    );
    expect(
      formatGoalExitLine({
        protocol: CHAT_GOAL_CHECKPOINT_PROTOCOL,
        loop: {
          objective: "migrate checkout",
          budget: {},
          iterationsCompleted: 2,
          tokensSpent: 12_000,
          status: "paused",
          stopReason: "interrupted",
          updatedAt: "2026-12-28T03:12:00.000Z",
        },
      }),
    ).toBe(
      "Goal saved: migrate checkout — reopen with omega --continue to pick up where you left off.\n",
    );
  });
});

describe("goal-checkpoint v1.18.0 ActiveGoalSnapshot durability", () => {
  it("round-trips rich ActiveGoalSnapshot fields (milestones, verification, elapsedMs, criteria) and formats them in reopen summary", () => {
    const rich: PersistedSessionGoalState = {
      protocol: CHAT_GOAL_CHECKPOINT_PROTOCOL,
      loop: {
        id: "goal-0123456789ab",
        title: "Migrate checkout routes",
        objective: "Migrate all 40 checkout routes to v2 cart API",
        budget: { maxIterations: 12 },
        iterationsCompleted: 4,
        tokensSpent: 52_000,
        status: "paused",
        stopReason: "paused",
        startedAt: "2027-01-01T10:00:00.000Z",
        lastProgressAt: "2027-01-01T10:14:20.000Z",
        updatedAt: "2027-01-01T10:14:20.000Z",
        elapsedMs: 860_000,
        milestones: [
          { id: "m1", label: "Routes 1-20", status: "completed" },
          { id: "m2", label: "Routes 21-40", status: "in_progress" },
        ],
        lastVerification: {
          status: "failed",
          checkedAt: "2027-01-01T10:14:00.000Z",
          summary: "1 route test failed",
          failedChecks: ["cart.test.ts"],
        },
        stallCount: 1,
        lastSummary: "Migrated routes 1-20 cleanly.",
        acceptanceCriteria: ["All 40 routes green"],
        remainingSteps: ["Fix cart.test.ts"],
        pauseReason: "Paused by you — run /goal resume to continue.",
      },
    };
    const serialized = serializeSessionGoalState(rich);
    const parsed = parseSessionGoalState(JSON.parse(JSON.stringify(serialized)));
    expect(parsed).toEqual(rich);

    const activeSnap = activeGoalSnapshotFromCheckpoint(parsed!.loop!);
    expect(activeSnap.id).toBe("goal-0123456789ab");
    expect(activeSnap.status).toBe("paused");
    expect(activeSnap.elapsedMs).toBe(860_000);
    expect(activeSnap.milestones).toHaveLength(2);
    expect(activeSnap.lastVerification?.failedChecks).toEqual(["cart.test.ts"]);

    const back = checkpointFromActiveGoalSnapshot(activeSnap, {
      budget: { maxIterations: 12 },
      stopReason: "paused",
      updatedAt: "2027-01-01T10:14:20.000Z",
    });
    expect(back.id).toBe("goal-0123456789ab");
    expect(back.elapsedMs).toBe(860_000);

    const summary = formatGoalReopenSummary(parsed);
    expect(summary).toContain("14m 20s");
    expect(summary).toContain("milestones 1/2");
    expect(summary).toContain("Verification: failed — 1 route test failed");
  });
});
