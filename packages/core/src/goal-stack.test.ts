import { describe, expect, it } from "vitest";
import {
  GoalStack,
  OMEGA_GOAL_STACK_PROTOCOL,
  type GoalFrame
} from "./goal-stack.js";

/**
 * L2 Goal / Subgoal Stack — `omega-goal-stack/v0`.
 *
 * Falsifiable proof suite:
 *   - protocol constant exported
 *   - push/pop LIFO (no id → most-recently-opened closes first)
 *   - pop by id (targets a specific open frame; unknown / already-closed → undefined)
 *   - default status "done"; explicit "abandoned" + note recorded
 *   - peek returns the current (top) open frame without closing it
 *   - noteProgress bumps lastProgressTurn (top frame and by id)
 *   - open-frame cap force-closes the OLDEST as "abandoned" with the collapse note
 *   - closed-history ring bound drops oldest closures
 *   - goal char cap (trim + slice)
 *   - stalledFrames boundary: >= stallTurns fires, < does not
 *   - render: "" when empty, current marker, topK elision line, exact format
 *   - determinism: two identically-driven stacks render identically + share ids
 *   - snapshots are immutable point-in-time copies (no leak)
 */
describe("goal-stack (omega-goal-stack/v0)", () => {
  // ---------------------------------------------------------------------------
  // Protocol export
  // ---------------------------------------------------------------------------

  it("exports the protocol constant", () => {
    expect(OMEGA_GOAL_STACK_PROTOCOL).toBe("omega-goal-stack/v0");
  });

  it("instance carries the protocol tag", () => {
    expect(new GoalStack().protocol).toBe("omega-goal-stack/v0");
  });

  // ---------------------------------------------------------------------------
  // push / peek / depth
  // ---------------------------------------------------------------------------

  describe("push / peek / depth", () => {
    it("push returns the opened frame with deterministic id, open status, and lastProgressTurn = openedTurn", () => {
      const s = new GoalStack();
      const f = s.push({ goal: "Implement the parser", turn: 3 });
      expect(f).toEqual({
        id: "g1",
        goal: "Implement the parser",
        openedTurn: 3,
        status: "open",
        lastProgressTurn: 3
      } satisfies GoalFrame);
    });

    it("ids increment g1, g2, g3 across pushes", () => {
      const s = new GoalStack();
      expect(s.push({ goal: "a", turn: 1 }).id).toBe("g1");
      expect(s.push({ goal: "b", turn: 2 }).id).toBe("g2");
      expect(s.push({ goal: "c", turn: 3 }).id).toBe("g3");
    });

    it("peek returns the most-recently opened frame without closing it", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      expect(s.peek()?.id).toBe("g2");
      expect(s.depth()).toBe(2); // peek did not pop
    });

    it("peek on an empty stack returns undefined", () => {
      expect(new GoalStack().peek()).toBeUndefined();
    });

    it("depth tracks the open count", () => {
      const s = new GoalStack();
      expect(s.depth()).toBe(0);
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      expect(s.depth()).toBe(2);
    });

    it("openFrames is oldest-first", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      s.push({ goal: "c", turn: 3 });
      expect(s.openFrames().map((f) => f.id)).toEqual(["g1", "g2", "g3"]);
    });
  });

  // ---------------------------------------------------------------------------
  // pop — LIFO, by id, status
  // ---------------------------------------------------------------------------

  describe("pop", () => {
    it("pops the most-recently opened frame (LIFO) when no id is given", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      const popped = s.pop({ turn: 5 });
      expect(popped?.id).toBe("g2");
      expect(s.peek()?.id).toBe("g1"); // g1 now on top
      expect(s.depth()).toBe(1);
    });

    it("defaults status to 'done'", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      expect(s.pop({ turn: 4 })?.status).toBe("done");
    });

    it("records an explicit 'abandoned' status and a note", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      const popped = s.pop({ status: "abandoned", turn: 6, note: "blocked on missing fixture" });
      expect(popped?.status).toBe("abandoned");
      expect(popped?.note).toBe("blocked on missing fixture");
    });

    it("stamps lastProgressTurn to the pop turn (terminal touch)", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      expect(s.pop({ turn: 9 })?.lastProgressTurn).toBe(9);
    });

    it("pops a specific frame by id (not the top)", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 }); // g1
      s.push({ goal: "b", turn: 2 }); // g2
      s.push({ goal: "c", turn: 3 }); // g3
      const popped = s.pop({ id: "g2", turn: 5 });
      expect(popped?.id).toBe("g2");
      expect(s.openFrames().map((f) => f.id)).toEqual(["g1", "g3"]);
    });

    it("returns undefined for an unknown id", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      expect(s.pop({ id: "gZZ", turn: 2 })).toBeUndefined();
      expect(s.depth()).toBe(1); // nothing closed
    });

    it("returns undefined popping an already-closed id", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      expect(s.pop({ id: "g1", turn: 2 })?.id).toBe("g1");
      expect(s.pop({ id: "g1", turn: 3 })).toBeUndefined();
    });

    it("returns undefined popping an empty stack", () => {
      expect(new GoalStack().pop({ turn: 1 })).toBeUndefined();
    });

    it("closed frames land in closedFrames oldest-closure-first", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      s.pop({ id: "g1", turn: 3 }); // close g1 first
      s.pop({ id: "g2", turn: 4 }); // close g2 second
      expect(s.closedFrames().map((f) => f.id)).toEqual(["g1", "g2"]);
    });
  });

  // ---------------------------------------------------------------------------
  // noteProgress
  // ---------------------------------------------------------------------------

  describe("noteProgress", () => {
    it("bumps lastProgressTurn on the top frame when no id is given", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      const updated = s.noteProgress({ turn: 7, note: "wrote failing test" });
      expect(updated?.id).toBe("g2");
      expect(updated?.lastProgressTurn).toBe(7);
      expect(updated?.note).toBe("wrote failing test");
    });

    it("bumps lastProgressTurn on a specific frame by id", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 }); // g1
      s.push({ goal: "b", turn: 2 }); // g2 (top)
      const updated = s.noteProgress({ id: "g1", turn: 9 });
      expect(updated?.id).toBe("g1");
      expect(updated?.lastProgressTurn).toBe(9);
      // Top frame g2 is untouched.
      expect(s.peek()?.lastProgressTurn).toBe(2);
    });

    it("an all-whitespace note does not overwrite an existing note but still bumps progress", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.noteProgress({ turn: 3, note: "first pass" });
      const updated = s.noteProgress({ turn: 5, note: "   " });
      expect(updated?.note).toBe("first pass");
      expect(updated?.lastProgressTurn).toBe(5);
    });

    it("returns undefined for an unknown id and on an empty stack", () => {
      const s = new GoalStack();
      expect(s.noteProgress({ turn: 1 })).toBeUndefined();
      s.push({ goal: "a", turn: 1 });
      expect(s.noteProgress({ id: "gZZ", turn: 2 })).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Open-frame cap → force-close oldest
  // ---------------------------------------------------------------------------

  describe("open-frame cap", () => {
    it("force-closes the OLDEST open frame as 'abandoned' with the collapse note when pushing beyond the cap", () => {
      const s = new GoalStack({ maxOpenFrames: 2 });
      s.push({ goal: "a", turn: 1 }); // g1
      s.push({ goal: "b", turn: 2 }); // g2
      s.push({ goal: "c", turn: 3 }); // g3 → forces g1 closed

      expect(s.depth()).toBe(2); // cap held
      expect(s.openFrames().map((f) => f.id)).toEqual(["g2", "g3"]);

      const closed = s.closedFrames();
      expect(closed).toHaveLength(1);
      expect(closed[0]?.id).toBe("g1");
      expect(closed[0]?.status).toBe("abandoned");
      expect(closed[0]?.note).toBe("collapsed: open-frame cap");
      expect(closed[0]?.lastProgressTurn).toBe(3); // stamped with the pushing turn
    });

    it("cap of 1 keeps only the newest frame open", () => {
      const s = new GoalStack({ maxOpenFrames: 1 });
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      expect(s.openFrames().map((f) => f.id)).toEqual(["g2"]);
      expect(s.closedFrames().map((f) => f.id)).toEqual(["g1"]);
    });
  });

  // ---------------------------------------------------------------------------
  // Closed-history ring bound
  // ---------------------------------------------------------------------------

  describe("closed-history bound", () => {
    it("drops the oldest closures beyond maxClosedHistory", () => {
      const s = new GoalStack({ maxClosedHistory: 3 });
      // Push+pop 5 frames one at a time → close order g1..g5.
      for (let i = 1; i <= 5; i++) {
        s.push({ goal: `goal-${i}`, turn: i });
        s.pop({ turn: i });
      }
      // Only the last 3 closures survive; g1 and g2 dropped.
      expect(s.closedFrames().map((f) => f.id)).toEqual(["g3", "g4", "g5"]);
    });

    it("maxClosedHistory of 0 keeps no closed frames", () => {
      const s = new GoalStack({ maxClosedHistory: 0 });
      s.push({ goal: "a", turn: 1 });
      s.pop({ turn: 2 });
      expect(s.closedFrames()).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Goal char cap
  // ---------------------------------------------------------------------------

  describe("goal char cap", () => {
    it("trims and caps a goal at maxGoalChars", () => {
      const s = new GoalStack({ maxGoalChars: 10 });
      const f = s.push({ goal: "   0123456789ABCDEFGH   ", turn: 1 });
      expect(f.goal).toBe("0123456789"); // trimmed then sliced to 10
      expect(f.goal.length).toBe(10);
    });

    it("defaults the cap to 500 chars", () => {
      const s = new GoalStack();
      const long = "x".repeat(600);
      expect(s.push({ goal: long, turn: 1 }).goal.length).toBe(500);
    });
  });

  // ---------------------------------------------------------------------------
  // stalledFrames boundary
  // ---------------------------------------------------------------------------

  describe("stalledFrames", () => {
    it("fires at exactly stallTurns (boundary inclusive) and not below", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 }); // lastProgressTurn = 1

      // turn 5, stallTurns 4 → age 4 >= 4 → stalled
      expect(s.stalledFrames({ turn: 5, stallTurns: 4 }).map((f) => f.id)).toEqual(["g1"]);
      // turn 5, stallTurns 5 → age 4 < 5 → not stalled
      expect(s.stalledFrames({ turn: 5, stallTurns: 5 })).toHaveLength(0);
    });

    it("a fresh progress touch resets the stall age", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.noteProgress({ turn: 8 }); // lastProgressTurn = 8
      // turn 10, stallTurns 5 → age 2 < 5 → not stalled
      expect(s.stalledFrames({ turn: 10, stallTurns: 5 })).toHaveLength(0);
    });

    it("returns stalled frames oldest-first and excludes closed frames", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 }); // g1
      s.push({ goal: "b", turn: 2 }); // g2
      s.pop({ id: "g2", turn: 2 });   // g2 closed → never stalled
      expect(s.stalledFrames({ turn: 20, stallTurns: 5 }).map((f) => f.id)).toEqual(["g1"]);
    });
  });

  // ---------------------------------------------------------------------------
  // render
  // ---------------------------------------------------------------------------

  describe("render", () => {
    it("returns '' when no frame is open", () => {
      const s = new GoalStack();
      expect(s.render({ turn: 1 })).toBe("");
      s.push({ goal: "a", turn: 1 });
      s.pop({ turn: 2 });
      expect(s.render({ turn: 3 })).toBe(""); // all closed → empty
    });

    it("renders the canonical block with the current marker (matches the DESIGN example)", () => {
      const s = new GoalStack();
      s.push({ goal: "Implement the parser", turn: 3 });          // g1
      s.push({ goal: "temporary", turn: 5 });                     // g2
      s.push({ goal: "Fix failing test test_parse_empty", turn: 7 }); // g3
      s.pop({ id: "g2", turn: 7 });                               // close g2
      s.noteProgress({ id: "g1", turn: 9 });                      // g1 progress at t9

      const expected =
        "[GOAL STACK — 2 open]\n" +
        "1. (g1, opened t3, last progress t9) Implement the parser\n" +
        "2. (g3, opened t7, last progress t7) Fix failing test test_parse_empty   <- current";
      expect(s.render({ turn: 10 })).toBe(expected);
    });

    it("marks only the most-recently opened frame as current (listed last)", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      const lines = s.render({ turn: 3 }).split("\n");
      expect(lines[1]).not.toMatch(/<- current/);
      expect(lines[2]).toMatch(/<- current$/);
      expect(lines[2]).toContain("g2");
    });

    it("elides older frames beyond topK and emits the elision line", () => {
      const s = new GoalStack();
      for (let i = 1; i <= 6; i++) s.push({ goal: `goal-${i}`, turn: i });
      const out = s.render({ turn: 10, topK: 4 });
      const lines = out.split("\n");
      expect(lines[0]).toBe("[GOAL STACK — 6 open]"); // header shows TRUE depth
      expect(lines[1]).toBe("… 2 older frames elided");
      // 4 kept frames = the most recent (g3..g6); current marker on the last.
      expect(lines).toHaveLength(6); // header + elision + 4 frames
      expect(out).toContain("g6");
      expect(out).not.toContain("(g1,");
      expect(lines[lines.length - 1]).toMatch(/<- current$/);
    });

    it("singular elision line for a single elided frame", () => {
      const s = new GoalStack();
      for (let i = 1; i <= 3; i++) s.push({ goal: `g${i}`, turn: i });
      expect(s.render({ turn: 5, topK: 2 })).toContain("… 1 older frame elided");
    });

    it("no elision line when open count is within topK", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      expect(s.render({ turn: 3, topK: 4 })).not.toContain("elided");
    });
  });

  // ---------------------------------------------------------------------------
  // Determinism
  // ---------------------------------------------------------------------------

  describe("determinism", () => {
    const drive = (s: GoalStack): void => {
      s.push({ goal: "Implement the parser", turn: 3 });
      s.push({ goal: "scratch", turn: 5 });
      s.push({ goal: "Fix failing test", turn: 7 });
      s.pop({ id: "g2", turn: 7 });
      s.noteProgress({ id: "g1", turn: 9 });
    };

    it("two identically-driven stacks render identically", () => {
      const a = new GoalStack();
      const b = new GoalStack();
      drive(a);
      drive(b);
      expect(a.render({ turn: 10 })).toBe(b.render({ turn: 10 }));
    });

    it("two identically-driven stacks assign identical ids and frame state", () => {
      const a = new GoalStack();
      const b = new GoalStack();
      drive(a);
      drive(b);
      expect(a.openFrames()).toEqual(b.openFrames());
      expect(a.closedFrames()).toEqual(b.closedFrames());
    });
  });

  // ---------------------------------------------------------------------------
  // abandonAll (fresh-start reseed)
  // ---------------------------------------------------------------------------

  describe("abandonAll closes every open frame for a fresh-start reseed", () => {
    it("closes all open frames as abandoned, stamps the turn and note, returns the count", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.push({ goal: "b", turn: 2 });
      s.push({ goal: "c", turn: 3 });
      expect(s.abandonAll({ turn: 7, note: "fresh-start reseed" })).toBe(3);
      expect(s.depth()).toBe(0);
      expect(s.peek()).toBeUndefined();
      const closed = s.closedFrames();
      expect(closed).toHaveLength(3);
      for (const f of closed) {
        expect(f.status).toBe("abandoned");
        expect(f.lastProgressTurn).toBe(7);
        expect(f.note).toBe("fresh-start reseed");
      }
      // render() of an empty stack is "" — the reseeded attempt sees no stale block.
      expect(s.render({ turn: 8 })).toBe("");
    });

    it("is fail-soft on an empty stack and preserves prior closed history", () => {
      const s = new GoalStack();
      expect(s.abandonAll({ turn: 1 })).toBe(0);
      s.push({ goal: "a", turn: 1 });
      s.pop({ turn: 2 });
      expect(s.abandonAll({ turn: 3 })).toBe(0);
      expect(s.closedFrames()).toHaveLength(1);
      expect(s.closedFrames()[0]?.status).toBe("done");
    });

    it("the stack remains usable after abandonAll (ids keep advancing)", () => {
      const s = new GoalStack();
      s.push({ goal: "a", turn: 1 });
      s.abandonAll({ turn: 2 });
      const next = s.push({ goal: "b", turn: 3 });
      expect(next.id).toBe("g2");
      expect(s.depth()).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Snapshot immutability
  // ---------------------------------------------------------------------------

  describe("snapshots do not leak internal state", () => {
    it("a returned frame is a point-in-time copy, unaffected by later mutation", () => {
      const s = new GoalStack();
      const first = s.push({ goal: "a", turn: 1 });
      s.noteProgress({ id: "g1", turn: 9, note: "later" });
      // The originally-returned snapshot is frozen at push time.
      expect(first.lastProgressTurn).toBe(1);
      expect(first.note).toBeUndefined();
      // A fresh read reflects the update.
      expect(s.peek()?.lastProgressTurn).toBe(9);
      expect(s.peek()?.note).toBe("later");
    });
  });
});
