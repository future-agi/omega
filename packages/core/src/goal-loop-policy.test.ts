import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIVE_GOAL_VISIBLE_STATUSES,
  GOAL_LOOP_POLICY_PROTOCOL,
  buildGoalCompactionAnchor,
  computeActiveGoalElapsedMs,
  createActiveGoalSnapshot,
  createGoalProgressWatchdog,
  deriveGoalTitle,
  evaluateGoalProgress,
  extractGoalAnchorUpdatesFromReply,
  fingerprintFailedGoalCall,
  fingerprintGoalCall,
  formatGoalCompactionAnchor,
  formatGoalElapsed,
  isActiveGoalIndicatorVisible,
  isTransientGoalErrorText,
  mergeGoalMilestones,
  parseActiveGoalSnapshot,
  serializeActiveGoalSnapshot,
  summarizeGoalMilestones,
  transitionActiveGoalSnapshot,
  type ActiveGoalSnapshot,
} from "./goal-loop-policy.js";

afterEach(() => {
  delete (Object.prototype as Record<string, unknown>).status;
  delete (Object.prototype as Record<string, unknown>).objective;
  delete (Object.prototype as Record<string, unknown>).lastVerification;
});

describe("ActiveGoalSnapshot contract & visibility", () => {
  it("creates, transitions, serializes, and parses the exact 1:1 ActiveGoalSnapshot schema", () => {
    const t0 = Date.parse("2027-01-01T10:00:00.000Z");
    const snap = createActiveGoalSnapshot({
      objective: "Migrate all 40 checkout routes to v2 cart API. Ensure tests pass.",
      maxIterations: 12,
      startedAt: new Date(t0).toISOString(),
      acceptanceCriteria: ["All 40 routes migrated", "pnpm test passes"],
      milestones: [
        { id: "m1", label: "Migrate routes 1-20", status: "completed" },
        { id: "m2", label: "Migrate routes 21-40", status: "in_progress" },
      ],
      mode: "autonomous",
    });

    expect(snap.id).toMatch(/^goal-[0-9a-f]{12}$/);
    expect(snap.title).toBe("Migrate all 40 checkout routes to v2 cart API. Ensure tests pass.");
    expect(
      deriveGoalTitle(
        "Migrate all 40 checkout routes to v2 cart API. Keep backwards-compatible telemetry and pass every integration test.",
        60,
      ),
    ).toBe("Migrate all 40 checkout routes to v2 cart API");
    expect(snap.status).toBe("active");
    expect(snap.iteration).toBe(0);
    expect(snap.maxIterations).toBe(12);
    expect(snap.stallCount).toBe(0);
    expect(isActiveGoalIndicatorVisible(snap)).toBe(true);
    expect(summarizeGoalMilestones(snap.milestones)).toMatchObject({
      completed: 1,
      total: 2,
      inProgress: 1,
      ratioLabel: "1/2",
    });

    // Advance 90 seconds, then pause: elapsedMs freezes at 90_000.
    const paused = transitionActiveGoalSnapshot(snap, {
      status: "paused",
      iteration: 3,
      nowMs: t0 + 90_000,
      lastProgressAt: new Date(t0 + 90_000).toISOString(),
      lastSummary: "Migrated routes 1-25.",
      pauseReason: "Paused by user",
    });
    expect(paused.status).toBe("paused");
    expect(paused.elapsedMs).toBe(90_000);
    expect(paused.resumedAt).toBeUndefined();
    expect(computeActiveGoalElapsedMs(paused, t0 + 500_000)).toBe(90_000);
    expect(isActiveGoalIndicatorVisible(paused)).toBe(true);

    // Resume 10 minutes later and advance 30 seconds -> total elapsed = 120_000 (pause time excluded!).
    const resumed = transitionActiveGoalSnapshot(paused, {
      status: "active",
      nowMs: t0 + 690_000,
    });
    expect(resumed.pauseReason).toBeUndefined();
    expect(computeActiveGoalElapsedMs(resumed, t0 + 720_000)).toBe(120_000);

    // Round-trip serialization
    const serialized = serializeActiveGoalSnapshot(resumed);
    const parsed = parseActiveGoalSnapshot(JSON.parse(JSON.stringify(serialized)));
    expect(parsed).toEqual(resumed);
  });

  it("shows indicator ONLY for active, verifying, paused, recovering", () => {
    const statuses: readonly ActiveGoalSnapshot["status"][] = [
      "active",
      "verifying",
      "paused",
      "recovering",
      "completed",
      "failed",
      "stopped",
    ];
    for (const status of statuses) {
      const snap = createActiveGoalSnapshot({ objective: "Ship it", status });
      expect(isActiveGoalIndicatorVisible(snap)).toBe(ACTIVE_GOAL_VISIBLE_STATUSES.has(status));
    }
    expect(isActiveGoalIndicatorVisible(undefined)).toBe(false);
  });

  it("resists Object.prototype pollution during parse and visibility checks", () => {
    (Object.prototype as Record<string, unknown>).status = "active";
    (Object.prototype as Record<string, unknown>).objective = "injected";
    expect(parseActiveGoalSnapshot({})).toBeUndefined();
    expect(isActiveGoalIndicatorVisible({} as ActiveGoalSnapshot)).toBe(false);
  });

  it("formats elapsed durations and derives titles cleanly", () => {
    expect(formatGoalElapsed(0)).toBe("0s");
    expect(formatGoalElapsed(42_900)).toBe("42s");
    expect(formatGoalElapsed(860_000)).toBe("14m 20s");
    expect(formatGoalElapsed(3_840_000)).toBe("1h 04m");
    expect(deriveGoalTitle("Fix the parser\x1b[31m\n\nwith extra spaces  ", 40)).toBe(
      "Fix the parser with extra spaces",
    );
  });
});

describe("GoalCompactionAnchor — survives auto-compaction without losing state or repeating work", () => {
  it("builds and formats a bounded compaction anchor with criteria, completed, remaining, and failed verification", () => {
    const snap = createActiveGoalSnapshot({
      objective: "Overhaul auth token refresh",
      status: "recovering",
      iteration: 4,
      maxIterations: 10,
      elapsedMs: 860_000,
      acceptanceCriteria: ["Refresh rotates token atomically", "All auth tests pass"],
      milestones: [
        { id: "m1", label: "Added atomic lock", status: "completed" },
        { id: "m2", label: "Update integration tests", status: "in_progress" },
      ],
      remainingSteps: ["Run vitest auth suite"],
      filesChanged: ["src/auth/refresh.ts", "src/auth/lock.ts"],
      lastVerification: {
        status: "failed",
        checkedAt: "2027-01-01T10:14:20.000Z",
        summary: "1 test failed",
        failedChecks: ["refresh.test.ts: concurrent retry race"],
      },
      stallCount: 1,
    });

    const anchor = buildGoalCompactionAnchor(snap, {
      recoveryDirective: "Inspect lock release ordering before re-running tests.",
    });
    expect(anchor.protocol).toBe(GOAL_LOOP_POLICY_PROTOCOL);
    expect(anchor.completedMilestones).toEqual(["Added atomic lock"]);
    expect(anchor.remainingSteps).toContain("Update integration tests");
    expect(anchor.remainingSteps).toContain("Run vitest auth suite");

    const text = formatGoalCompactionAnchor(anchor);
    expect(text).toContain("[ACTIVE GOAL ANCHOR — RECOVERING · iter 4/10 · 14m 20s]");
    expect(text).toContain("Objective: Overhaul auth token refresh");
    expect(text).toContain("Completed (do not repeat):");
    expect(text).toContain("- [x] Added atomic lock");
    expect(text).toContain("Remaining steps:");
    expect(text).toContain("- [ ] Update integration tests");
    expect(text).toContain(
      "Last verification (failed): 1 test failed | failed: refresh.test.ts: concurrent retry race",
    );
    expect(text).toContain("Recovery directive: Inspect lock release ordering");
    expect(text).toContain("[/ACTIVE GOAL ANCHOR]");
  });

  it("extracts checkboxes and prefixed progress updates and merges without duplicating", () => {
    const updates = extractGoalAnchorUpdatesFromReply(
      [
        "Made solid progress on the refactor.",
        "- [x] Extracted shared goal policy",
        "- [ ] Wire StatusBar badge",
        "Completed: Added unit tests",
        "Next: Capture tmux screenshots",
      ].join("\n"),
    );

    expect(updates.completedMilestones).toEqual([
      "Extracted shared goal policy",
      "Added unit tests",
    ]);
    expect(updates.remainingSteps).toEqual(["Wire StatusBar badge", "Capture tmux screenshots"]);
    expect(updates.summary).toBe("Made solid progress on the refactor.");

    const merged = mergeGoalMilestones(
      [{ id: "m1", label: "Extracted shared goal policy", status: "pending" }],
      { completed: updates.completedMilestones, remaining: updates.remainingSteps },
    );
    expect(merged.find((m) => m.label === "Extracted shared goal policy")?.status).toBe(
      "completed",
    );
    expect(merged.find((m) => m.label === "Wire StatusBar badge")?.status).toBe("pending");
  });
});

describe("GoalProgressWatchdog & evaluateGoalProgress — anti-stall, repeated-failure, transient error, verification gate", () => {
  it("detects repeated identical failing tool calls, injects blocker recovery, then pauses cleanly", () => {
    const watchdog = createGoalProgressWatchdog({
      repeatedFailureRecoveryThreshold: 2,
      repeatedFailurePauseThreshold: 3,
      maxRecoveryAttempts: 3,
    });
    const failedCall = {
      name: "shell_exec",
      arguments: { cmd: "pnpm test" },
      error: "FAIL src/auth.test.ts at 2027-01-01T10:00:01Z line 12345",
    };
    const failedCallLaterTimestamp = {
      name: "shell_exec",
      arguments: { cmd: "pnpm test" },
      error: "FAIL src/auth.test.ts at 2027-01-01T10:05:44Z line 99999",
    };
    expect(fingerprintFailedGoalCall(failedCall)).toBe(
      fingerprintFailedGoalCall(failedCallLaterTimestamp),
    );

    const d1 = watchdog.evaluate({
      iteration: 1,
      assistantText: "Ran tests, saw failure.",
      tokensSpent: 500,
      toolCalls: 1,
      failedCalls: [failedCall],
    });
    expect(d1.action).toBe("continue");

    const d2 = watchdog.evaluate({
      iteration: 2,
      assistantText: "Ran tests again, still failing.",
      tokensSpent: 1000,
      toolCalls: 1,
      failedCalls: [failedCallLaterTimestamp],
    });
    expect(d2.action).toBe("recover");
    expect(d2.nextStatus).toBe("recovering");
    expect(d2.tactic).toBe("summarize_blockers_and_inspect");
    expect(d2.directive).toContain("Do NOT retry the exact same command unchanged");

    const d3 = watchdog.evaluate({
      iteration: 3,
      assistantText: "Ran tests a third time.",
      tokensSpent: 1500,
      toolCalls: 1,
      failedCalls: [failedCallLaterTimestamp],
    });
    expect(d3.action).toBe("pause");
    expect(d3.nextStatus).toBe("paused");
    expect(d3.stopReason).toBe("repeated-failure");
  });

  it("recovers from bounded transient turn failures before pausing honestly", () => {
    const watchdog = createGoalProgressWatchdog({
      maxTransientErrorRecoveries: 2,
      maxRecoveryAttempts: 3,
    });
    expect(isTransientGoalErrorText("503 Service Temporarily Unavailable")).toBe(true);
    expect(isTransientGoalErrorText("Invalid API key")).toBe(false);

    const r1 = watchdog.evaluate({
      iteration: 1,
      assistantText: "",
      tokensSpent: 200,
      turnFailed: true,
      transientError: true,
      errorMessage: "503 Service Temporarily Unavailable",
    });
    expect(r1.action).toBe("recover");
    expect(r1.nextStatus).toBe("recovering");
    expect(r1.tactic).toBe("recover_from_transient_error");

    const r2 = watchdog.evaluate({
      iteration: 2,
      assistantText: "",
      tokensSpent: 300,
      turnFailed: true,
      transientError: true,
      errorMessage: "socket hang up",
    });
    expect(r2.action).toBe("recover");

    const r3 = watchdog.evaluate({
      iteration: 3,
      assistantText: "",
      tokensSpent: 400,
      turnFailed: true,
      transientError: true,
      errorMessage: "socket hang up",
    });
    expect(r3.action).toBe("pause");
    expect(r3.stopReason).toBe("turn-failed");
  });

  it("enforces verification-backed completion: premature claim -> verifying -> failed check continues -> passed check completes", () => {
    const watchdog = createGoalProgressWatchdog({
      requireVerificationForCompletion: true,
      maxUnverifiedCompletionRetries: 1,
    });

    // Premature completion claim without verification -> verifying!
    const v1 = watchdog.evaluate({
      iteration: 1,
      assistantText: "All done!",
      tokensSpent: 400,
      toolCalls: 1,
      claimedComplete: true,
    });
    expect(v1.action).toBe("verify");
    expect(v1.nextStatus).toBe("verifying");
    expect(v1.tactic).toBe("run_verification_checks");

    // Verification runs and FAILS -> continues with exact failed checks!
    const v2 = watchdog.evaluate({
      iteration: 2,
      assistantText: "Ran checks and claimed done",
      tokensSpent: 900,
      toolCalls: 2,
      claimedComplete: true,
      currentRunId: "run-2",
      verification: {
        status: "failed",
        checkedAt: "2027-01-01T10:02:00.000Z",
        summary: "2 unit tests failed",
        runId: "run-2",
        failedChecks: ["goal-loop.test.ts: stall recovery"],
      },
    });
    expect(v2.action).toBe("continue");
    expect(v2.nextStatus).toBe("active");
    expect(v2.directive).toContain("goal-loop.test.ts: stall recovery");

    // Verification PASSES on current run -> completed!
    const v3 = watchdog.evaluate({
      iteration: 3,
      assistantText: "Fixed and verified.",
      tokensSpent: 1300,
      toolCalls: 2,
      claimedComplete: true,
      currentRunId: "run-3",
      verification: {
        status: "passed",
        checkedAt: "2027-01-01T10:04:00.000Z",
        summary: "All checks passed",
        mode: "executed_spec",
        runId: "run-3",
      },
    });
    expect(v3.action).toBe("complete");
    expect(v3.nextStatus).toBe("completed");
    expect(v3.stopReason).toBe("objective-met");
  });

  it("recovers once on stall before pausing, and counts key-order-independent calls as progress", () => {
    expect(fingerprintGoalCall({ name: "edit", arguments: { a: 1, b: 2 } })).toBe(
      fingerprintGoalCall({ name: "edit", arguments: { b: 2, a: 1 } }),
    );

    const d1 = evaluateGoalProgress({
      observation: { iteration: 1, assistantText: "Thinking...", tokensSpent: 100, toolCalls: 0 },
      config: { stallRecoveryThreshold: 2, stallPauseThreshold: 3 },
    });
    expect(d1.action).toBe("continue");
    expect(d1.stallCount).toBe(1);

    const d2 = evaluateGoalProgress({
      observation: {
        iteration: 2,
        assistantText: "Still thinking...",
        tokensSpent: 200,
        toolCalls: 0,
      },
      watchdogState: d1.nextWatchdogState,
      config: { stallRecoveryThreshold: 2, stallPauseThreshold: 3 },
    });
    expect(d2.action).toBe("recover");
    expect(d2.nextStatus).toBe("recovering");
    expect(d2.tactic).toBe("replan_and_change_approach");

    const d3 = evaluateGoalProgress({
      observation: {
        iteration: 3,
        assistantText: "Still thinking...",
        tokensSpent: 300,
        toolCalls: 0,
      },
      watchdogState: d2.nextWatchdogState,
      config: { stallRecoveryThreshold: 2, stallPauseThreshold: 3 },
    });
    expect(d3.action).toBe("pause");
    expect(d3.stopReason).toBe("stalled");
  });
});
