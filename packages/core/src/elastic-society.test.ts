import { describe, it, expect, vi } from "vitest";
import { runElasticSociety, mapWithConcurrency, type ParallelUnit } from "./elastic-society.js";

const units = (n: number): ParallelUnit[] => Array.from({ length: n }, (_, i) => ({ id: `u${i}`, subtask: `unit ${i}` }));

describe("mapWithConcurrency", () => {
  it("runs all items, preserves order, bounds in-flight count", async () => {
    let inFlight = 0, peak = 0;
    const out = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (x) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight--; return x * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBeLessThanOrEqual(2);
  });
});

describe("runElasticSociety — fork-join, elastic", () => {
  it("scales membership to the decomposition (N units → N members), forks, joins, verifies pass", async () => {
    const solveMember = vi.fn(async (u: ParallelUnit) => `did ${u.id}`);
    const collaborate = vi.fn(async () => {});
    const r = await runElasticSociety({
      decomposeParallel: async () => units(4),
      solveMember,
      collaborate,
      verify: async () => ({ passed: true }),
      maxMembers: 8,
    });
    expect(r.accepted).toBe(true);
    expect(r.peakMembers).toBe(4);          // scaled to the 4 independent units
    expect(solveMember).toHaveBeenCalledTimes(4); // one member per unit, in parallel
    expect(collaborate).toHaveBeenCalledOnce();   // came back and collaborated (the JOIN)
    expect(r.rounds).toBe(1);
  });

  it("runs every unit the decomposer returns, never more than maxMembers at once (overflow waits, it is not dropped)", async () => {
    let inFlight = 0, peak = 0;
    const solved: string[] = [];
    const totals = new Set<number>();
    const collaborate = vi.fn(async () => {});
    const r = await runElasticSociety({
      decomposeParallel: async () => units(10),
      solveMember: async (u, ctx) => {
        peak = Math.max(peak, ++inFlight);
        totals.add(ctx.total);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight--;
        solved.push(u.id);
        return u.id;
      },
      collaborate,
      verify: async () => ({ passed: true }),
      maxMembers: 4,
    });
    expect(r.accepted).toBe(true);
    expect(r.rounds).toBe(1);
    expect(solved.sort()).toEqual(units(10).map((u) => u.id).sort()); // all 10 solved in the one round
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBe(4);
    expect(r.peakMembers).toBe(4);
    expect([...totals]).toEqual([10]);
    expect(collaborate.mock.calls[0]![0]).toHaveLength(10); // the JOIN sees every unit's result
  });

  it("maxConcurrent below maxMembers bounds the in-flight count; every unit still runs", async () => {
    let inFlight = 0, peak = 0;
    const solveMember = vi.fn(async (u: ParallelUnit) => {
      peak = Math.max(peak, ++inFlight);
      await Promise.resolve();
      inFlight--;
      return u.id;
    });
    const progress: Array<[string, Record<string, unknown>]> = [];
    const r = await runElasticSociety({
      decomposeParallel: async () => units(20),
      solveMember,
      collaborate: async () => {},
      verify: async () => ({ passed: true }),
      maxMembers: 5,
      maxConcurrent: 3,
      onProgress: (stage, meta) => progress.push([stage, meta]),
    });
    expect(r.peakMembers).toBe(5);
    expect(solveMember).toHaveBeenCalledTimes(20);
    expect(peak).toBeLessThanOrEqual(3);
    // 20 units, at most 3 in flight: seven waves deep (ceil(20 / 3)), not ceil(20 / maxMembers) = 4.
    expect(progress.find(([stage]) => stage === "society_scale")?.[1]).toMatchObject({ requested: 20, members: 5, waves: 7 });
  });

  it("re-decomposes/re-forks on failure until pass (keep-trying, elastic per round)", async () => {
    let round = 0;
    const decomposeParallel = vi.fn(async () => { round++; return units(round); }); // 1 unit, then 2, then 3…
    const r = await runElasticSociety({
      decomposeParallel,
      solveMember: async (u) => u.id,
      collaborate: async () => {},
      verify: async () => ({ passed: round >= 3 }), // passes on the 3rd generation
      maxMembers: 8,
    });
    expect(r.accepted).toBe(true);
    expect(r.rounds).toBe(3);
    expect(r.peakMembers).toBe(3); // grew 1 → 2 → 3 as the work re-decomposed
  });

  it("a member failure is captured, not fatal — collaborate still runs with the survivors", async () => {
    const collaborate = vi.fn(async (results) => {
      expect(results).toHaveLength(3);
      expect(results.filter((x: { error?: string }) => x.error)).toHaveLength(1);
    });
    const r = await runElasticSociety({
      decomposeParallel: async () => units(3),
      solveMember: async (u) => { if (u.id === "u1") throw new Error("boom"); return u.id; },
      collaborate,
      verify: async () => ({ passed: true }),
    });
    expect(r.accepted).toBe(true);
    expect(collaborate).toHaveBeenCalledOnce();
  });

  it("circuit-breaks after K consecutive all-member-failure rounds (no 1000-round runaway on a systemic failure)", async () => {
    // Every member fails instantly (an outage / expired token). Without the breaker this churns to the
    // 1000-round cap; with it (default 3) it stops fast and surfaces the error.
    const solveMember = vi.fn(async () => { throw new Error("fetch failed"); });
    const collaborate = vi.fn(async () => {});
    const r = await runElasticSociety({
      decomposeParallel: async () => units(2),
      solveMember,
      collaborate,
      verify: async () => ({ passed: false, reason: "nope" }),
    });
    expect(r.accepted).toBe(false);
    expect(r.rounds).toBe(3); // stopped at the 3rd all-failed round, NOT 1000
    expect(r.lastVerdict?.observed).toContain("fetch failed");
    expect(r.lastVerdict?.inconclusive).toBe(true);
    expect(solveMember.mock.calls.length).toBeLessThanOrEqual(6); // 3 rounds × 2 members, never thousands
    // Rounds 1 & 2 still JOIN+verify (the breaker only trips on the 3rd consecutive all-failure); the
    // point is it STOPS at 3 rather than churning to the 1000-round cap.
    expect(collaborate).toHaveBeenCalledTimes(2);
  });

  it("a partial-success round RESETS the breaker (only ALL-failure rounds count toward it)", async () => {
    let round = 0;
    const r = await runElasticSociety({
      decomposeParallel: async () => { round++; return units(2); },
      // round 1: all fail; round 2: one succeeds (resets); round 3+: all fail again → needs 3 MORE to trip.
      solveMember: async (u) => {
        if (round === 2 && u.id === "u0") return "ok";
        throw new Error("fetch failed");
      },
      collaborate: async () => {},
      verify: async () => ({ passed: false, reason: "nope" }),
      circuitBreakerRounds: 2,
    });
    expect(r.accepted).toBe(false);
    // r1 all-fail (count 1), r2 partial (reset 0), r3 all-fail (1), r4 all-fail (2 → trip).
    expect(r.rounds).toBe(4);
  });

  it("stops at the time budget (does not loop forever on a never-passing task)", async () => {
    let t = 0;
    const r = await runElasticSociety({
      decomposeParallel: async () => units(2),
      solveMember: async (u) => u.id,
      collaborate: async () => { t += 100; },
      verify: async () => ({ passed: false, reason: "nope" }),
      deadlineMs: 250,
      now: () => t,
    });
    expect(r.accepted).toBe(false);
    expect(r.rounds).toBeGreaterThanOrEqual(1);
    expect(r.rounds).toBeLessThan(10); // budget stopped it
  });

  it("counts an EMPTY (non-throwing) member as a failure — one empty + one throw is an all-failure round", async () => {
    // DEFECT B: a member returning "" without throwing used to count as a success. Here u0 returns
    // empty and u1 throws every round — BOTH are failures, so the breaker trips at 2 rounds.
    const r = await runElasticSociety({
      decomposeParallel: async () => units(2),
      solveMember: async (u) => { if (u.id === "u0") return ""; throw new Error("fetch failed"); },
      collaborate: async () => {},
      verify: async () => ({ passed: false, reason: "nope" }),
      circuitBreakerRounds: 2,
    });
    expect(r.accepted).toBe(false);
    expect(r.rounds).toBe(2); // every round was all-failure (empty counts as failed) → trips at 2
    expect(r.lastVerdict?.inconclusive).toBe(true);
    expect(r.lastVerdict?.reason).toContain("every member failed");
    // The first failed result is the EMPTY member (no error to sample) — proving it was counted.
    expect(r.lastVerdict?.observed).toBe("unknown error");
  });

  it("a lone EMPTY-output member does NOT reset the breaker (silent empty is failure, not success)", async () => {
    // DEFECT B: before the fix, round 2's all-empty fork "succeeded" and reset the counter, so the
    // breaker never tripped. Now empty counts as failure: r1 throw, r2 empty, r3 throw = 3 in a row.
    let round = 0;
    const r = await runElasticSociety({
      decomposeParallel: async () => { round++; return units(2); },
      solveMember: async () => { if (round === 2) return ""; throw new Error("fetch failed"); },
      collaborate: async () => {},
      verify: async () => ({ passed: false, reason: "nope" }),
      circuitBreakerRounds: 3,
    });
    expect(r.accepted).toBe(false);
    expect(r.rounds).toBe(3); // the empty round did NOT reset the streak
    expect(r.lastVerdict?.inconclusive).toBe(true);
  });

  it("stops after a FORK that runs past the wall-clock deadline (no JOIN, no VERIFY, no next round)", async () => {
    // DEFECT B: the deadline used to be checked only at the top of a round, so a long fork started
    // another round past the deadline. Now the check right after the fork stops it there.
    let t = 0;
    const decomposeParallel = vi.fn(async () => units(2));
    const collaborate = vi.fn(async () => {});
    const verify = vi.fn(async () => ({ passed: true }));
    const r = await runElasticSociety({
      decomposeParallel,
      solveMember: async (u) => { t = 300; return u.id; }, // the fork itself burns the budget
      collaborate,
      verify,
      deadlineMs: 250,
      now: () => t,
    });
    expect(r.accepted).toBe(false);
    expect(r.rounds).toBe(1);
    expect(r.lastVerdict?.inconclusive).toBe(true);
    expect(r.lastVerdict?.reason).toBe("elastic society stopped at its wall-clock deadline after the fork");
    expect(collaborate).not.toHaveBeenCalled(); // stopped right after the fork — no JOIN, no VERIFY,
    expect(verify).not.toHaveBeenCalled();
    expect(decomposeParallel).toHaveBeenCalledTimes(1); // and no next round.
  });

  it("stops after JOIN + VERIFY that runs past the deadline (a slow integration cannot buy another round)", async () => {
    let t = 0;
    const decomposeParallel = vi.fn(async () => units(2));
    const r = await runElasticSociety({
      decomposeParallel,
      solveMember: async (u) => u.id,
      collaborate: async () => { t = 300; }, // the JOIN burns the budget
      verify: async () => ({ passed: false, reason: "nope" }),
      deadlineMs: 250,
      now: () => t,
    });
    expect(r.accepted).toBe(false);
    expect(r.rounds).toBe(1); // one full round ran; the post-verify deadline check broke the loop
    expect(decomposeParallel).toHaveBeenCalledTimes(1); // never started a second round
    expect(r.lastVerdict?.passed).toBe(false); // the verify verdict stands (not overwritten by the stop)
  });

  it("falls back to a single whole-task member when decomposition yields nothing", async () => {
    const solveMember = vi.fn(async (u: ParallelUnit) => u.id);
    const r = await runElasticSociety({
      decomposeParallel: async () => [],
      solveMember,
      collaborate: async () => {},
      verify: async () => ({ passed: true }),
    });
    expect(r.peakMembers).toBe(1);
    expect(solveMember).toHaveBeenCalledOnce();
  });

  it("stops at the next round boundary when the outer signal aborts mid-fork (Esc cancels the run)", async () => {
    // The caller's interrupt (TUI Esc/Ctrl-C) must cancel the whole society, not just detach the UI:
    // the loop checks the signal at the top of every round and stops BEFORE spending another fork.
    const controller = new AbortController();
    const decomposeParallel = vi.fn(async () => units(2));
    const r = await runElasticSociety({
      decomposeParallel,
      solveMember: async (u) => { controller.abort(); return u.id; }, // Esc lands during the first fork
      collaborate: async () => {},
      verify: async () => ({ passed: false, reason: "not yet" }), // would otherwise re-fork
      signal: controller.signal,
    });
    expect(r.accepted).toBe(false);
    expect(r.rounds).toBe(1); // one full round ran; the top-of-round abort check broke the loop
    expect(r.lastVerdict?.inconclusive).toBe(true);
    expect(r.lastVerdict?.reason).toBe("elastic society aborted by the caller");
    expect(decomposeParallel).toHaveBeenCalledTimes(1); // never started a second round
  });

  it("a pre-aborted signal stops the run before ANY decompose/fork spends", async () => {
    const controller = new AbortController();
    controller.abort();
    const decomposeParallel = vi.fn(async () => units(2));
    const solveMember = vi.fn(async (u: ParallelUnit) => u.id);
    const r = await runElasticSociety({
      decomposeParallel,
      solveMember,
      collaborate: async () => {},
      verify: async () => ({ passed: true }),
      signal: controller.signal,
    });
    expect(r.accepted).toBe(false);
    expect(r.rounds).toBe(0);
    expect(r.lastVerdict?.reason).toBe("elastic society aborted by the caller");
    expect(decomposeParallel).not.toHaveBeenCalled();
    expect(solveMember).not.toHaveBeenCalled();
  });
});

describe("runElasticSociety — maxConcurrent is capped by maxMembers", () => {
  it("maxConcurrent above maxMembers never runs more than maxMembers units in flight", async () => {
    let inFlight = 0, peak = 0;
    const progress: Array<[string, Record<string, unknown>]> = [];
    const r = await runElasticSociety({
      decomposeParallel: async () => units(12),
      solveMember: async (u) => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight--;
        return u.id;
      },
      collaborate: async () => {},
      verify: async () => ({ passed: true }),
      maxMembers: 3,
      maxConcurrent: 10,
      onProgress: (kind, detail) => progress.push([kind, detail]),
    });
    expect(r.accepted).toBe(true);
    expect(peak).toBe(3);
    const scale = progress.find(([k]) => k === "society_scale");
    expect(scale?.[1]).toMatchObject({ maxConcurrent: 3, waves: 4 });
  });
});
