import { describe, expect, it } from "vitest";
import {
  createDiffScopeGuard,
  createTimeBudgetGovernor,
  createWorkingTreeHygieneGuard,
  type GitCommandRunner,
} from "@omega/core";
import {
  GracefulFinalizationHook,
  createGracefulFinalizationHook,
  wireRuntimeHarnessTelemetry,
  type RuntimeHarnessTelemetryEvent,
  type SignalTarget,
} from "./graceful-finalization.js";

function createFakeSignalTarget(): SignalTarget & { emit(sig: "SIGTERM" | "SIGINT"): void } {
  const map = new Map<string, Set<() => void>>();
  return {
    on(sig, fn) {
      let set = map.get(sig);
      if (!set) {
        set = new Set();
        map.set(sig, set);
      }
      set.add(fn);
    },
    off(sig, fn) {
      map.get(sig)?.delete(fn);
    },
    emit(sig) {
      for (const fn of map.get(sig) ?? []) {
        fn();
      }
    },
  };
}

describe("GracefulFinalizationHook", () => {
  it("aborts work, runs hygiene reconciliation, evaluates diff scope, flushes state, and streams telemetry", async () => {
    const order: string[] = [];
    const execGit: GitCommandRunner = async (args) => {
      if (args[0] === "status") {
        return {
          stdout: " M src/fix.ts\n M tests/fixtures/cache.sqlite\n",
          stderr: "",
        };
      }
      if (args[0] === "checkout") {
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "diff" && args.includes("--numstat")) {
        return { stdout: "6\t2\tsrc/fix.ts\n", stderr: "" };
      }
      return { stdout: "diff --git a/src/fix.ts b/src/fix.ts\n", stderr: "" };
    };

    let clock = 0;
    const budgetGovernor = createTimeBudgetGovernor({
      wallClockBudgetMs: 1_000,
      now: () => clock,
    });
    const hygieneGuard = createWorkingTreeHygieneGuard({
      cwd: "/repo",
      intentionalPaths: ["src/fix.ts"],
      execGit,
      now: () => clock,
    });
    const diffScopeGuard = createDiffScopeGuard({
      cwd: "/repo",
      execGit,
      now: () => clock,
    });
    const hook = createGracefulFinalizationHook({
      graceWindowMs: 5_000,
      hygieneGuard,
      diffScopeGuard,
      onAbortActiveWork: () => {
        order.push("abort");
      },
      onFlushState: ({ hygieneReport, diffScopeReport }) => {
        order.push(`flush:${hygieneReport?.revertedPaths.length ?? 0}:${diffScopeReport?.status ?? "none"}`);
      },
      now: () => clock,
    });

    const telemetry: RuntimeHarnessTelemetryEvent[] = [];
    const disposeTelemetry = wireRuntimeHarnessTelemetry({
      budgetGovernor,
      hygieneGuard,
      diffScopeGuard,
      finalizationHook: hook,
      sink: (ev) => telemetry.push(ev),
    });

    clock = 900;
    budgetGovernor.evaluate();

    const result = await hook.finalize("SIGTERM");
    // Idempotent second call returns exact same result without re-running steps.
    const second = await hook.finalize("SIGINT");
    expect(second).toBe(result);

    expect(result.timedOut).toBe(false);
    expect(result.errors).toEqual([]);
    expect(result.hygieneReport?.revertedPaths).toEqual(["tests/fixtures/cache.sqlite"]);
    expect(result.diffScopeReport?.status).toBe("clean");
    expect(order).toEqual(["abort", "flush:1:clean"]);

    expect(telemetry.map((e) => e.type)).toEqual([
      "budget:phase_shift",
      "budget:edit_nudge",
      "finalization:started",
      "hygiene:reconciled",
      "diff_scope:evaluated",
      "finalization:completed",
    ]);

    disposeTelemetry();
  });

  it("installs and uninstalls SIGTERM/SIGINT handlers cleanly", async () => {
    const fakeProc = createFakeSignalTarget();
    const hook = new GracefulFinalizationHook({ graceWindowMs: 2_000 });
    let completedTrigger: string | null = null;

    const uninstall = hook.installSignalHandlers(fakeProc, (res) => {
      completedTrigger = res.trigger;
    });

    fakeProc.emit("SIGTERM");
    await hook.finalize("SIGTERM");
    expect(completedTrigger).toBe("SIGTERM");

    uninstall();
  });

  it("bounds slow finalization work by graceWindowMs", async () => {
    const hook = new GracefulFinalizationHook({
      graceWindowMs: 25,
      onFlushState: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
    });
    const res = await hook.finalize("budget_exhausted");
    expect(res.timedOut).toBe(true);
    expect(res.errors.some((e) => e.includes("exceeded grace window"))).toBe(true);
  });
});
