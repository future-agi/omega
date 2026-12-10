import { describe, it, expect } from "vitest";
import {
  EMPTY_WATCH_LEDGER,
  WATCH_MEMBER_LINE_CAP,
  foldSocietyWatch,
  foldSocietyWatchCollabEvent,
  societyWatchFromTree,
  watchMembers,
  watchRunningCount,
} from "./society-watch-ledger.js";
import { foldSocietyTree } from "../../society/fold-tree.js";
import type { SocietyEvent } from "../../society/contract.js";

/** Fold an event log into a tree at a given prefix length (a "snapshot" as the TUI would receive it). */
const snapshotAt = (events: readonly SocietyEvent[], n: number) => foldSocietyTree(events.slice(0, n));

/** A 3-member run: two members with tools (one still working), one that finishes. */
const EVENTS: SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "ship the release", at: 1_000 },
  { kind: "plan", nodeId: "build", parentId: "root", title: "build team" },
  { kind: "agent.start", nodeId: "build", agentId: "a1", label: "coder", task: "write the patch", at: 1_100 },
  { kind: "agent.start", nodeId: "build", agentId: "a2", label: "tester", task: "run the suite", at: 1_150 },
  { kind: "agent.start", nodeId: "build", agentId: "a3", label: "scribe", task: "draft notes", at: 1_200 },
  { kind: "agent.tool", nodeId: "build", agentId: "a1", toolName: "edit_file", ok: true },
  { kind: "agent.delta", nodeId: "build", agentId: "a1", text: "editing runtime.ts" },
  { kind: "agent.tool", nodeId: "build", agentId: "a2", toolName: "run_tests", ok: false },
  { kind: "agent.end", nodeId: "build", agentId: "a3", ok: true, summary: "notes drafted", at: 2_000 },
];

describe("society-watch-ledger", () => {
  it("returns prev unchanged when the tree has no root yet", () => {
    const empty = foldSocietyTree([]);
    expect(foldSocietyWatch(EMPTY_WATCH_LEDGER, empty)).toBe(EMPTY_WATCH_LEDGER);
  });

  it("records each member with a delegated subtask, in stable first-seen order", () => {
    const ledger = societyWatchFromTree(snapshotAt(EVENTS, 5)); // through all three agent.starts
    const members = watchMembers(ledger);
    expect(members.map((m) => m.id)).toEqual(["a1", "a2", "a3"]);
    expect(members.map((m) => m.label)).toEqual(["coder", "tester", "scribe"]);
    // SW-3 delegated marker carries the start task verbatim.
    expect(members[0]!.subtask).toBe("write the patch");
    expect(members[0]!.lines[0]).toEqual({ kind: "delegated", text: "write the patch" });
  });

  it("folds successive snapshots into per-member tool + activity + joined lines", () => {
    // Feed snapshots incrementally, the way the TUI folds throttled onSocietyTree trees.
    let ledger = EMPTY_WATCH_LEDGER;
    for (let n = 1; n <= EVENTS.length; n += 1) {
      ledger = foldSocietyWatch(ledger, snapshotAt(EVENTS, n));
    }
    const by = new Map(watchMembers(ledger).map((m) => [m.id, m]));

    const a1 = by.get("a1")!;
    expect(a1.toolCount).toBe(1);
    expect(a1.lines).toContainEqual({ kind: "tool", text: "edit_file", ok: true });
    expect(a1.lines).toContainEqual({ kind: "activity", text: "editing runtime.ts" });
    expect(a1.status).toBe("running");

    // a2 ran a FAILED tool — the ok flag rides the tool line so the overlay can flag it.
    const a2 = by.get("a2")!;
    expect(a2.lines).toContainEqual({ kind: "tool", text: "run_tests", ok: false });

    // a3 finished → a joined marker carrying its final summary verbatim (never invented).
    const a3 = by.get("a3")!;
    expect(a3.status).toBe("ok");
    expect(a3.endedAt).toBe(2_000);
    expect(a3.lines).toContainEqual({ kind: "joined", text: "notes drafted", ok: true });
    expect(watchRunningCount(ledger)).toBe(2);
  });

  it("does not re-append an unchanged narration delta across identical snapshots", () => {
    // Seen from its start (subtask = task), then the delta snapshot folded twice (as the throttle repeats).
    let ledger = foldSocietyWatch(EMPTY_WATCH_LEDGER, snapshotAt(EVENTS, 3)); // a1 started
    const delta = snapshotAt(EVENTS, 7); // a1 narration = "editing runtime.ts"
    ledger = foldSocietyWatch(ledger, delta);
    ledger = foldSocietyWatch(ledger, delta); // same snapshot again
    const a1 = ledger.members.get("a1")!;
    const activityLines = a1.lines.filter((l) => l.kind === "activity" && l.text === "editing runtime.ts");
    expect(activityLines).toHaveLength(1);
  });

  it("caps each member's line list at ~WATCH_MEMBER_LINE_CAP, keeping the delegated head", () => {
    const long: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "big job" },
      { kind: "agent.start", nodeId: "root", agentId: "z", label: "worker", task: "grind" },
    ];
    let ledger = foldSocietyWatch(EMPTY_WATCH_LEDGER, foldSocietyTree(long));
    for (let i = 0; i < 40; i += 1) {
      long.push({ kind: "agent.delta", nodeId: "root", agentId: "z", text: `step ${i}` });
      ledger = foldSocietyWatch(ledger, foldSocietyTree(long));
    }
    const z = ledger.members.get("z")!;
    expect(z.lines.length).toBeLessThanOrEqual(WATCH_MEMBER_LINE_CAP);
    expect(z.lines[0]).toEqual({ kind: "delegated", text: "grind" });
    // The newest deltas survive; the oldest middle ones were dropped.
    expect(z.lines).toContainEqual({ kind: "activity", text: "step 39" });
    expect(z.lines).not.toContainEqual({ kind: "activity", text: "step 0" });
  });

  it("folds live human messages, approval gates, steer/rewind controls, and per-agent computer logs", () => {
    let ledger = societyWatchFromTree(snapshotAt(EVENTS, 5));
    ledger = foldSocietyWatchCollabEvent(ledger, {
      type: "blackboard_message",
      agentId: "a1",
      actorId: "user-alice",
      text: "prioritize patch"
    });
    ledger = foldSocietyWatchCollabEvent(ledger, {
      type: "approval_decided",
      agentId: "a1",
      actorId: "user-alice",
      text: "deploy approved",
      ok: true
    });
    ledger = foldSocietyWatchCollabEvent(ledger, {
      type: "computer_activity",
      agentId: "a1",
      actorId: "a1",
      text: "npm test (exit 0)",
      ok: true
    });
    ledger = foldSocietyWatchCollabEvent(ledger, {
      type: "agent_steered",
      agentId: "a1",
      actorId: "user-alice",
      text: "use fast path"
    });
    const a1 = ledger.members.get("a1")!;
    expect(a1.lines).toContainEqual({ kind: "human", text: "user-alice: prioritize patch" });
    expect(a1.lines).toContainEqual({ kind: "approval", text: "user-alice: deploy approved", ok: true });
    expect(a1.lines).toContainEqual({ kind: "computer", text: "a1: npm test (exit 0)", ok: true });
    expect(a1.lines).toContainEqual({ kind: "control", text: "user-alice: use fast path" });
  });
});
