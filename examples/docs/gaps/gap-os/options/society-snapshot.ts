// SocietySchedulerInput and SocietyRosterMemberInput: ids from your own generator, a member whose
// capacity is exceeded until rebalance moves work off it, and a new scheduler rehydrated from a
// snapshot with the same roster and open work.
import { SocietySchedulerError, createSocietyScheduler } from "@omega/core";

export async function main() {
  let next = 0;
  const input = {
    societyId: "support-floor",
    nowIso: () => "2026-09-27T09:00:00.000Z",
    idGen: () => `id-${++next}` // (1)
  };
  const scheduler = createSocietyScheduler(input);
  scheduler.spawn({ process: { id: "ana" }, role: "agent", capacity: 1 }); // (2)
  scheduler.admit("ana");
  scheduler.assign({ id: "t-1", description: "Refund request" }, { memberId: "ana" });
  scheduler.assign({ id: "t-2", description: "Password reset" }, { memberId: "ana", withinCapacity: false });
  scheduler.scaleUp(1, () => ({ process: { id: "bo" }, role: "agent", capacity: 2 }));
  const moved = scheduler.rebalance(); // (3)
  const open = scheduler.listAssignments({ open: true });
  const after = open.map((assignment) => `${assignment.workItem.id}@${assignment.memberId}`);

  const rehydrated = createSocietyScheduler({ ...input, snapshot: scheduler.snapshot() }); // (4)
  let wrongSociety = "";
  try {
    createSocietyScheduler({ societyId: "other", snapshot: scheduler.snapshot() });
  } catch (error) {
    wrongSociety = (error as SocietySchedulerError).code;
  }
  return {
    firstEventId: scheduler.getLedger()[0]?.id,
    moved: moved.map((event) => event.handoff?.workItem),
    after,
    roster: rehydrated.listMembers().map((m) => `${m.process.id}:${m.status}`),
    rehydratedOpen: rehydrated.listAssignments().filter((a) => a.status === "assigned").length,
    wrongSociety
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
