import { expect, it, vi } from "vitest";
import {
  isCardAddress,
  isWorkAddress,
  nextMarked,
  pageIn,
  rowAround,
  runOfRow,
  teamAddress,
  threadAddress,
  workAddress,
  WorkFlowState,
  workKey,
} from "./work-flow-state.js";

it("gives every row an address of its own, whatever stands in the id of an agent", () => {
  expect(workAddress(7)).toBe("omega://work/7");
  expect(isCardAddress(workAddress(7))).toBe(true);
  expect(isCardAddress(workAddress(7, "s4"))).toBe(false);
  expect(isWorkAddress("omega://steps")).toBe(false);
  const id = "run/1 team:a/b";
  expect(pageIn(threadAddress(7, id))).toEqual({ helper: id, isTeam: false });
  expect(pageIn(teamAddress(7, id))).toEqual({ helper: id, isTeam: true });
  expect(pageIn(workAddress(7, "agent", id))).toBeUndefined();
  expect(runOfRow("run-closed-12")).toBe(12);
  expect(runOfRow("run-closed-own-stop")).toBeUndefined();
});

it("opens and closes one row at a time; only the agents are open at first", () => {
  const state = new WorkFlowState();
  const card = workAddress(1);
  expect(state.isOpen(card)).toBe(false);
  expect(state.isOpen(workAddress(1, "agents"))).toBe(true);
  state.turn(card);
  state.turn(workAddress(1, "agents"));
  expect([
    state.isOpen(card),
    state.isOpen(workAddress(1, "agents")),
    state.isOpen(workAddress(2)),
  ]).toEqual([true, false, false]);
  state.turn(card);
  expect(state.isOpen(card)).toBe(false);
});

it("draws only the card that a change is about", () => {
  const state = new WorkFlowState();
  const heard = vi.fn();
  state.subscribe(heard);
  const [one, two] = [workAddress(1), workAddress(12)];
  const before = [state.sign(one), state.sign(two)];
  state.light(workAddress(1, "s4"));
  expect(state.sign(one)).not.toBe(before[0]);
  expect(state.sign(two)).toBe(before[1]);
  // The pointer that stays on a row is no news.
  state.light(workAddress(1, "s4"));
  expect(heard).toHaveBeenCalledTimes(1);
  state.light(undefined);
  expect(state.sign(one)).toBe(before[0]);
});

it("knows the keys as the terminals send them, and leaves all others to the message", () => {
  for (const raw of ["\u001bOS", "\u001b[1;1S", "\u001b[14~", "\u001b[57367u"])
    expect(workKey(raw)).toBe("begin");
  for (const raw of ["\u001b[A", "\u001bOA", "\u001b[1;1:1A", "\u001b[Z"])
    expect(workKey(raw)).toBe("up");
  for (const raw of ["\u001b[B", "\t", "\u001b[9u"]) expect(workKey(raw)).toBe("down");
  for (const raw of ["\r", " ", "e", "\u001b[13u", "\u001b[101;1u"])
    expect(workKey(raw)).toBe("turn");
  expect(workKey("\u001b[C")).toBe("open");
  expect(workKey("\u001b[D")).toBe("close");
  expect(workKey("\u001b")).toBe("leave");
  for (const raw of ["a", "hello", "\u001b[1;5A", "\u001b[13;2u", "\u0003", "ee"])
    expect(workKey(raw)).toBeUndefined();
});

it("goes up and down between the rows, and from a closed row to the one around it", () => {
  const rows = [workAddress(1), workAddress(1, "s1"), workAddress(1, "s2")];
  expect(nextMarked(rows, rows[0], "down")).toBe(rows[1]);
  expect(nextMarked(rows, rows[2], "down")).toBe(rows[2]);
  expect(nextMarked(rows, rows[0], "up")).toBe(rows[0]);
  expect(nextMarked(rows, "omega://work/9", "up")).toBe(rows[2]);
  expect(rowAround(workAddress(1, "s2"))).toBe(rows[0]);
  expect(rowAround(workAddress(1, "agent", "a"))).toBe(workAddress(1, "agents"));
  expect(rowAround(threadAddress(1, "a"))).toBe(workAddress(1, "agent", "a"));
  expect(rowAround(workAddress(1))).toBeUndefined();
});
