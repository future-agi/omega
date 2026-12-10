import { describe, expect, it } from "vitest";

import type { JsonObject } from "./types.js";
import {
  createSocietyScheduler,
  SocietySchedulerError,
  type Assignment,
  type SocietyEvent,
  type SocietyScheduler,
  type SocietySchedulerSnapshot
} from "./harness-os/society/index.js";
import {
  createDurableSociety,
  type SocietyPersistenceStore
} from "./harness-os/runtime/society-persistence.js";

const SOCIETY_ID = "soc-sched-reassign";

type ReassignUnavailableFn = (
  workItemId: string,
  opts: {
    readonly reason: string;
    readonly unavailableMemberIds: readonly string[];
    readonly withinCapacity?: boolean;
    readonly successorMetadata?: JsonObject;
  }
) => Assignment;

function getReassignUnavailable(society: SocietyScheduler): ReassignUnavailableFn {
  const fn = Reflect.get(society, "reassignUnavailable");
  expect(typeof fn).toBe("function");
  return (fn as ReassignUnavailableFn).bind(society);
}

function addActive(society: SocietyScheduler, id: string, capacity = 1): void {
  society.spawn({ process: { id, kind: "worker", societyId: SOCIETY_ID }, capacity });
  society.admit(id);
}

describe("society scheduler: reassignUnavailable", () => {
  it("refusals leave the scheduler as it was", () => {
    const society = createSocietyScheduler({ societyId: SOCIETY_ID, nowIso: () => "2026-01-01T00:00:00.000Z" });
    addActive(society, "m1");
    addActive(society, "m2");
    society.assign({ id: "w1", description: "task 1" }, { memberId: "m1" });

    const before = JSON.stringify(society.snapshot());
    const reassign = getReassignUnavailable(society);

    const expectCode = (fn: () => unknown, code: string) => {
      try {
        fn();
        expect.unreachable(`expected ${code}`);
      } catch (error) {
        expect(error).toBeInstanceOf(SocietySchedulerError);
        expect((error as SocietySchedulerError).code).toBe(code);
      }
    };

    expectCode(() => reassign("w1", { reason: "dead", unavailableMemberIds: ["m2"] }), "INVALID_ARGUMENT");
    expectCode(() => reassign("w1", { reason: "   ", unavailableMemberIds: ["m1"] }), "INVALID_ARGUMENT");
    expectCode(() => reassign("w1", { reason: "dead", unavailableMemberIds: ["m1", "m2"] }), "NO_ACTIVE_MEMBER");
    expectCode(
      () => reassign("w1", { reason: "dead", unavailableMemberIds: ["m1"], successorMetadata: [] as unknown as JsonObject }),
      "INVALID_ARGUMENT"
    );
    expectCode(() => reassign("missing", { reason: "dead", unavailableMemberIds: ["m1"] }), "UNKNOWN_ASSIGNMENT");

    expect(JSON.stringify(society.snapshot())).toBe(before);
  });

  it("capacity is enforced by default and over-subscription is explicit", () => {
    const society = createSocietyScheduler({ societyId: SOCIETY_ID, nowIso: () => "2026-01-01T00:00:00.000Z" });
    addActive(society, "m1", 1);
    addActive(society, "m2", 1);
    society.assign({ id: "w1", description: "task 1" }, { memberId: "m1" });
    society.assign({ id: "w2", description: "task 2" }, { memberId: "m2" });

    const reassign = getReassignUnavailable(society);
    const before = JSON.stringify(society.snapshot());
    try {
      reassign("w1", { reason: "dead", unavailableMemberIds: ["m1"] });
      expect.unreachable("expected CAPACITY_EXCEEDED");
    } catch (error) {
      expect(error).toBeInstanceOf(SocietySchedulerError);
      expect((error as SocietySchedulerError).code).toBe("CAPACITY_EXCEEDED");
    }
    expect(JSON.stringify(society.snapshot())).toBe(before);

    const moved = reassign("w1", { reason: "dead", unavailableMemberIds: ["m1"], withinCapacity: false });
    expect(moved.memberId).toBe("m2");
    expect(moved.status).toBe("assigned");

    const afterMove = JSON.stringify(society.snapshot());
    try {
      reassign("w1", { reason: "dead", unavailableMemberIds: ["m1"], withinCapacity: false });
      expect.unreachable("expected INVALID_ARGUMENT");
    } catch (error) {
      expect(error).toBeInstanceOf(SocietySchedulerError);
      expect((error as SocietySchedulerError).code).toBe("INVALID_ARGUMENT");
    }
    expect(JSON.stringify(society.snapshot())).toBe(afterMove);
  });

  it("selection prefers spare capacity, then least load", () => {
    const society = createSocietyScheduler({ societyId: SOCIETY_ID, nowIso: () => "2026-01-01T00:00:00.000Z" });
    addActive(society, "dead", 1);
    addActive(society, "full-low", 1);
    addActive(society, "room-higher", 3);
    society.assign({ id: "w-dead", description: "dead work" }, { memberId: "dead" });
    society.assign({ id: "w-f1", description: "full work" }, { memberId: "full-low" });
    society.assign({ id: "w-r1", description: "room work 1" }, { memberId: "room-higher" });
    society.assign({ id: "w-r2", description: "room work 2" }, { memberId: "room-higher" });

    const reassign = getReassignUnavailable(society);
    const moved = reassign("w-dead", { reason: "member_unavailable: terminal (killed)", unavailableMemberIds: ["dead"] });
    expect(moved.memberId).toBe("room-higher");
    expect(society.getLedger().filter((e) => e.kind === "handoff")).toHaveLength(1);
  });

  it("successor metadata goes on the successor only", () => {
    const society = createSocietyScheduler({ societyId: SOCIETY_ID, nowIso: () => "2026-01-01T00:00:00.000Z" });
    addActive(society, "m1");
    addActive(society, "m2");
    society.assign({ id: "w1", description: "task 1", metadata: { originKey: "keep" } }, { memberId: "m1" });

    const reassign = getReassignUnavailable(society);
    const reason = "member_unavailable: terminal (killed)";
    const moved = reassign("w1", {
      reason,
      unavailableMemberIds: ["m1"],
      successorMetadata: { dispatchRecoveryNonce: "nonce-1" }
    });

    expect(moved.workItem.metadata).toEqual({ originKey: "keep", dispatchRecoveryNonce: "nonce-1" });
    const episodes = society.listAssignments({ workItemId: "w1" });
    expect(episodes).toHaveLength(2);
    expect(episodes[0]?.workItem.metadata).toEqual({ originKey: "keep" });
    expect(episodes[1]?.workItem.metadata).toEqual({ originKey: "keep", dispatchRecoveryNonce: "nonce-1" });

    const handoff = society.getLedger().find((e) => e.kind === "handoff");
    expect(handoff?.handoff?.reason).toBe(reason);
    expect(handoff?.payload).toMatchObject({ origin: "unavailable", reason });
  });

  it("the durable proxy persists the handoff at once", () => {
    const inner = createSocietyScheduler({ societyId: SOCIETY_ID, nowIso: () => "2026-01-01T00:00:00.000Z" });
    addActive(inner, "m1");
    addActive(inner, "m2");
    inner.assign({ id: "w1", description: "task 1" }, { memberId: "m1" });

    const persistedBatches: Array<readonly SocietyEvent[]> = [];
    let latestSnapshot: SocietySchedulerSnapshot | undefined;
    const store: SocietyPersistenceStore = {
      loadSnapshot: () => latestSnapshot,
      loadLedger: () => persistedBatches.flat(),
      persist(_societyId, events, snapshot) {
        persistedBatches.push(events);
        latestSnapshot = snapshot;
      }
    };

    const durable = createDurableSociety(inner, store);
    const reassign = getReassignUnavailable(durable);
    reassign("w1", { reason: "member_unavailable: terminal (killed)", unavailableMemberIds: ["m1"] });

    expect(persistedBatches).toHaveLength(1);
    expect(persistedBatches[0]).toHaveLength(1);
    expect(persistedBatches[0]?.[0]?.kind).toBe("handoff");

    const restored = createSocietyScheduler({ societyId: SOCIETY_ID, snapshot: latestSnapshot! });
    const episodes = restored.listAssignments({ workItemId: "w1" });
    expect(episodes.map((e) => e.status)).toEqual(["handed_off", "assigned"]);
    expect(restored.listAssignments({ workItemId: "w1", open: true })).toHaveLength(1);
  });
});
