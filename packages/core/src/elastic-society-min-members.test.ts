/**
 * `ElasticSocietyOptions.minMembers` and the interaction room's `route(..., { metadata })` work (audit
 * F-L07-17), through the public SDK.
 *
 *  - An elastic round with fewer units than `minMembers` runs `minMembers` members: the units are repeated
 *    in order (unit 1, unit 2, ..., unit 1 again) and each run is an independent attempt of its unit, so
 *    `collaborate` receives every attempt and can keep the best. The audit's repro, `minMembers: 5` with
 *    one unit, used to run one member.
 *  - `minMembers` that is not a positive whole number throws a `RangeError` before any round.
 *  - Route `metadata` is on every delivery record and reaches the recipient's `onDeliver` handler. It used
 *    to be accepted and dropped.
 *
 * Zero spend.
 */
import { describe, expect, it } from "vitest";

import {
  createInteractionRoom,
  runElasticSociety,
  type InteractionParticipant,
  type MemberResult,
  type RoomDeliveryTrace
} from "./index.js";

describe("ElasticSocietyOptions.minMembers", () => {
  it("runs minMembers attempts when a round has fewer units (the audit's repro: 5 members for 1 unit)", async () => {
    const runs: { id: string; index: number; total: number; attempt: number; attempts: number }[] = [];
    let joined: readonly MemberResult[] = [];
    const result = await runElasticSociety({
      decomposeParallel: async () => [{ id: "only", subtask: "the one unit" }],
      solveMember: async (unit, ctx) => {
        runs.push({ id: unit.id, index: ctx.index, total: ctx.total, attempt: ctx.attempt, attempts: ctx.attempts });
        return `attempt ${ctx.attempt} of ${unit.id}`;
      },
      collaborate: async (results) => { joined = results; },
      verify: async () => ({ passed: true }),
      minMembers: 5,
      maxMembers: 8
    });

    expect(result.accepted).toBe(true);
    expect(result.peakMembers).toBe(5);
    expect(runs.map((run) => run.attempt)).toEqual([1, 2, 3, 4, 5]);
    expect(runs.every((run) => run.id === "only" && run.total === 5 && run.attempts === 5)).toBe(true);
    expect(joined.map((member) => [member.unit.id, member.attempt, member.output])).toEqual([
      ["only", 1, "attempt 1 of only"], ["only", 2, "attempt 2 of only"], ["only", 3, "attempt 3 of only"],
      ["only", 4, "attempt 4 of only"], ["only", 5, "attempt 5 of only"]
    ]);
  });

  it("repeats several units in order and gives each its own attempt count", async () => {
    const runs: string[] = [];
    await runElasticSociety({
      decomposeParallel: async () => [{ id: "a", subtask: "unit a" }, { id: "b", subtask: "unit b" }],
      solveMember: async (unit, ctx) => { runs.push(`${unit.id}#${ctx.attempt}/${ctx.attempts}`); return "ok"; },
      collaborate: async () => undefined,
      verify: async () => ({ passed: true }),
      minMembers: 5,
      maxConcurrent: 1
    });
    expect(runs).toEqual(["a#1/3", "b#1/2", "a#2/3", "b#2/2", "a#3/3"]);
  });

  it("adds nobody when the round already has minMembers units or more", async () => {
    const runs: string[] = [];
    let joined: readonly MemberResult[] = [];
    await runElasticSociety({
      decomposeParallel: async () => [{ id: "a", subtask: "a" }, { id: "b", subtask: "b" }, { id: "c", subtask: "c" }],
      solveMember: async (unit, ctx) => { runs.push(`${unit.id}:${ctx.total}:${ctx.attempt}/${ctx.attempts}`); return "ok"; },
      collaborate: async (results) => { joined = results; },
      verify: async () => ({ passed: true }),
      minMembers: 2
    });
    expect(runs).toEqual(["a:3:1/1", "b:3:1/1", "c:3:1/1"]);
    expect(joined.every((member) => !("attempt" in member))).toBe(true);
  });

  it.each([0, -1, 1.5, Number.NaN])("throws a RangeError for minMembers %s before any round", async (minMembers) => {
    let decomposed = 0;
    await expect(runElasticSociety({
      decomposeParallel: async () => { decomposed += 1; return []; },
      solveMember: async () => "ok",
      collaborate: async () => undefined,
      verify: async () => ({ passed: true }),
      minMembers
    })).rejects.toThrow(RangeError);
    expect(decomposed).toBe(0);
  });
});

describe("InteractionRoom route metadata", () => {
  const permissions = { canSpeak: true, canHear: true, canAddress: true };
  const people: InteractionParticipant[] = [
    { id: "a", kind: "agent", displayName: "A", permissions },
    { id: "b", kind: "agent", displayName: "B", permissions },
    { id: "c", kind: "agent", displayName: "C", permissions }
  ];
  const frame = { frameId: "f-1", kind: "text", text: "hello" } as never;

  it("is on every delivery record and reaches the recipient's onDeliver handler (verify probe S7)", async () => {
    const delivered: { to: string; delivery: RoomDeliveryTrace | undefined }[] = [];
    const room = createInteractionRoom({
      participants: people,
      onDeliver: (_frame, _from, to, _turn, delivery) => { delivered.push({ to: to.id, delivery }); }
    });
    const routed = room.route(frame, "a", { addresseeIds: ["c"], metadata: { ticket: "T-1" } });

    expect(routed.traces.map((trace) => trace.metadata)).toEqual([{ ticket: "T-1" }]);
    expect(room.deliveryLog().map((trace) => trace.metadata)).toEqual([{ ticket: "T-1" }]);
    expect(delivered).toEqual([{ to: "c", delivery: routed.traces[0] }]);
  });

  it("is on broadcast and blocked records too, and absent when not given", () => {
    const room = createInteractionRoom({ participants: people });
    const broadcast = room.route(frame, "a", { metadata: { round: 2 } });
    expect(broadcast.traces.map((trace) => [trace.toId, trace.metadata])).toEqual([["b", { round: 2 }], ["c", { round: 2 }]]);
    const blocked = room.route(frame, "a", { addresseeIds: ["ghost"], metadata: { round: 3 } });
    expect(blocked.traces[0]).toMatchObject({ status: "blocked", metadata: { round: 3 } });
    expect("metadata" in room.route(frame, "a").traces[0]!).toBe(false);
  });
});
