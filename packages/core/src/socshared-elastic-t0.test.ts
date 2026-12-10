import { describe, expect, it } from "vitest";
import { runElasticSociety, type MemberResult } from "./elastic-society.js";

const units = ["a", "b", "c"].map((id) => ({ id, subtask: `work ${id}` }));

describe("SOCSHARED T0 elastic cancellation and replicated failures", () => {
  it.each(["decompose", "member", "collaborate", "verify"] as const)(
    "does not accept a run cancelled during %s even when verification would pass",
    async (phase) => {
      const controller = new AbortController();
      const stages: string[] = [];
      const abortAt = (stage: typeof phase) => { if (stage === phase) controller.abort(new Error("fixture cancelled")); };
      const result = await runElasticSociety({
        signal: controller.signal, minMembers: 5, maxMembers: 2, maxConcurrent: 1,
        decomposeParallel: async () => { stages.push("decompose"); abortAt("decompose"); return units; },
        solveMember: async (unit) => { stages.push(`member:${unit.id}`); abortAt("member"); return "finished"; },
        collaborate: async () => { stages.push("collaborate"); abortAt("collaborate"); },
        verify: async () => { stages.push("verify"); abortAt("verify"); return { passed: true }; },
      });
      expect(result.accepted).toBe(false);
      expect(result.rounds).toBe(1);
      expect(result.lastVerdict).toMatchObject({ passed: false, inconclusive: true });
      if (phase === "decompose") expect(stages).toEqual(["decompose"]);
      if (phase === "member") expect(stages).toEqual(["decompose", "member:a"]);
      if (phase === "collaborate") expect(stages.at(-1)).toBe("collaborate");
    },
  );

  it("does not dispatch queued minMembers attempts after the first member cancels", async () => {
    const controller = new AbortController();
    const attempts: number[] = [];
    await runElasticSociety({
      signal: controller.signal, minMembers: 7, maxConcurrent: 1,
      decomposeParallel: async () => [units[0]!],
      solveMember: async (_unit, ctx) => {
        attempts.push(ctx.attempt);
        controller.abort(new Error("stop queued replicas"));
        return "first result";
      },
      collaborate: async () => undefined,
      verify: async () => ({ passed: false }),
    });
    expect(attempts).toEqual([1]);
  });

  it.each(["society_scale", "society_forked", "society_verify"])("honors cancellation from the %s progress callback", async (stage) => {
    const controller = new AbortController();
    const calls: string[] = [];
    const result = await runElasticSociety({
      signal: controller.signal,
      decomposeParallel: async () => units,
      solveMember: async () => { calls.push("member"); return "done"; },
      collaborate: async () => { calls.push("collaborate"); },
      verify: async () => { calls.push("verify"); return { passed: true }; },
      onProgress: (current) => { if (current === stage) controller.abort(); },
    });
    expect(result).toMatchObject({ accepted: false, rounds: 1, lastVerdict: { inconclusive: true } });
    if (stage === "society_scale") expect(calls).toEqual([]);
    if (stage === "society_forked") expect(calls).toEqual(["member", "member", "member"]);
  });

  it("preserves finite lower-bound clamping and records completed evidence without counting queued attempts", async () => {
    const controller = new AbortController();
    const progress: Array<[string, Record<string, unknown>]> = [];
    const result = await runElasticSociety({
      signal: controller.signal, maxMembers: 0, maxConcurrent: -2, minMembers: 7,
      decomposeParallel: async () => [units[0]!],
      solveMember: async () => { controller.abort(); return "completed evidence"; },
      collaborate: async () => { throw new Error("must not join after cancellation"); },
      verify: async () => ({ passed: true }),
      onProgress: (stage, meta) => { progress.push([stage, meta]); },
    });
    expect(result).toMatchObject({ accepted: false, rounds: 1, peakMembers: 1 });
    expect(progress.find(([stage]) => stage === "society_scale")?.[1]).toMatchObject({ maxMembers: 1, maxConcurrent: 1 });
    expect(progress.find(([stage]) => stage === "society_forked")?.[1]).toMatchObject({ solved: 1, failed: 0 });
    expect(progress.filter(([stage]) => stage === "elastic_aborted")).toEqual([["elastic_aborted", { roundsRun: 1 }]]);
  });

  it("retains each failed replicated attempt alongside the surviving attempts in the join", async () => {
    let joined: readonly MemberResult[] = [];
    const result = await runElasticSociety({
      minMembers: 5, maxMembers: 2, maxConcurrent: 2,
      decomposeParallel: async () => [units[0]!, units[1]!],
      solveMember: async (unit, ctx) => {
        if (ctx.attempt === 2) throw new Error(`failed ${unit.id} attempt 2`);
        return `${unit.id} attempt ${ctx.attempt}/${ctx.attempts}`;
      },
      collaborate: async (results) => { joined = results; },
      verify: async () => ({ passed: true }),
    });
    expect(result).toMatchObject({ accepted: true, rounds: 1, peakMembers: 2 });
    expect(joined.map((member) => [member.unit.id, member.attempt])).toEqual([
      ["a", 1], ["b", 1], ["a", 2], ["b", 2], ["a", 3],
    ]);
    expect(joined.filter((member) => member.error !== undefined).map((member) => member.error)).toEqual([
      "failed a attempt 2", "failed b attempt 2",
    ]);
    expect(joined.filter((member) => member.error === undefined).map((member) => member.output)).toEqual([
      "a attempt 1/3", "b attempt 1/2", "a attempt 3/3",
    ]);
  });
});
