import { describe, expect, it } from "vitest";
import { historySearchAction, historySearchMatch, historySearchPlaces } from "./history-search.js";

const history = ["fix the tests", "hello world", "help me fix lint"] as const;

const key = (partial: Record<string, boolean> = {}) => ({
  return: false,
  escape: false,
  ctrl: false,
  meta: false,
  backspace: false,
  delete: false,
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  tab: false,
  shift: false,
  ...partial
});

describe("historySearchMatch (I7)", () => {
  it("matches newest-first, case-insensitively", () => {
    expect(historySearchMatch(history, { query: "FIX", skip: 0 })).toBe("help me fix lint");
    expect(historySearchMatch(history, { query: "fix", skip: 1 })).toBe("fix the tests");
  });

  it("empty query matches the newest entry (readline parity)", () => {
    expect(historySearchMatch(history, { query: "", skip: 0 })).toBe("help me fix lint");
  });

  it("returns undefined past the last match", () => {
    expect(historySearchMatch(history, { query: "fix", skip: 2 })).toBeUndefined();
    expect(historySearchMatch(history, { query: "nope", skip: 0 })).toBeUndefined();
  });
});

describe("historySearchAction (I7)", () => {
  it("printable chars extend the query and restart at the newest match", () => {
    const a = historySearchAction({ query: "f", skip: 1 }, "i", key(), history);
    expect(a).toEqual({ kind: "update", state: { query: "fi", skip: 0 } });
  });

  it("Ctrl-R steps to the next-older match and clamps at the oldest", () => {
    const step = historySearchAction({ query: "fix", skip: 0 }, "r", key({ ctrl: true }), history);
    expect(step).toEqual({ kind: "update", state: { query: "fix", skip: 1 } });
    const clamped = historySearchAction({ query: "fix", skip: 1 }, "r", key({ ctrl: true }), history);
    expect(clamped).toEqual({ kind: "none" });
  });

  it("a rebound search chord steps instead of Ctrl-R", () => {
    const stepBinding = { ctrl: true, meta: false, input: "o" };
    expect(historySearchAction({ query: "fix", skip: 0 }, "o", key({ ctrl: true }), history, { stepBinding }))
      .toEqual({ kind: "update", state: { query: "fix", skip: 1 } });
    expect(historySearchAction({ query: "fix", skip: 0 }, "r", key({ ctrl: true }), history, { stepBinding }))
      .toEqual({ kind: "none" });
    // ctrl+g cancels by default, but steps when it is the search chord.
    expect(historySearchAction({ query: "fix", skip: 0 }, "g", key({ ctrl: true }), history, { stepBinding: { ctrl: true, meta: false, input: "g" } }))
      .toEqual({ kind: "update", state: { query: "fix", skip: 1 } });
  });

  it("searches the expanded text of a paste token but returns the entry as remembered", () => {
    const token = "see [pasted 1313 chars — sent in full]";
    const searchText = (entry: string) => (entry === token ? "see PASTED qqq OSCAR" : entry);
    const withPaste = ["older", token, "newer"];
    expect(historySearchMatch(withPaste, { query: "oscar", skip: 0 }, searchText)).toBe(token);
    expect(historySearchMatch(withPaste, { query: "oscar", skip: 0 })).toBeUndefined();
    expect(historySearchAction({ query: "oscar", skip: 0 }, "", key({ return: true }), withPaste, { searchText }))
      .toEqual({ kind: "accept", value: token, index: 1 });
  });

  it("Down goes to the next older one and Up back, and both stop at the ends", () => {
    expect(historySearchAction({ query: "fix", skip: 0 }, "", key({ downArrow: true }), history)).toEqual({ kind: "update", state: { query: "fix", skip: 1 } });
    expect(historySearchAction({ query: "fix", skip: 1 }, "", key({ downArrow: true }), history)).toEqual({ kind: "none" });
    expect(historySearchAction({ query: "fix", skip: 1 }, "", key({ upArrow: true }), history)).toEqual({ kind: "update", state: { query: "fix", skip: 0 } });
    expect(historySearchAction({ query: "fix", skip: 0 }, "", key({ upArrow: true }), history)).toEqual({ kind: "none" });
  });

  it("Ctrl-U clears what was typed", () => {
    expect(historySearchAction({ query: "fix", skip: 1 }, "u", key({ ctrl: true }), history)).toEqual({ kind: "update", state: { query: "", skip: 0 } });
  });

  it("Enter accepts the match; falls back to the raw query when nothing matches", () => {
    expect(historySearchAction({ query: "hello", skip: 0 }, "", key({ return: true }), history))
      .toEqual({ kind: "accept", value: "hello world", index: history.indexOf("hello world") });
    expect(historySearchAction({ query: "zzz", skip: 0 }, "", key({ return: true }), history))
      .toEqual({ kind: "accept", value: "zzz" });
  });

  it("Esc and Ctrl-G cancel; backspace on an empty query cancels too", () => {
    expect(historySearchAction({ query: "x", skip: 0 }, "", key({ escape: true }), history)).toEqual({ kind: "cancel" });
    expect(historySearchAction({ query: "x", skip: 0 }, "g", key({ ctrl: true }), history)).toEqual({ kind: "cancel" });
    expect(historySearchAction({ query: "", skip: 0 }, "", key({ backspace: true }), history)).toEqual({ kind: "cancel" });
  });

  it("backspace shrinks the query and resets the skip", () => {
    expect(historySearchAction({ query: "fix", skip: 2 }, "", key({ backspace: true }), history))
      .toEqual({ kind: "update", state: { query: "fi", skip: 0 } });
  });
});

describe("historySearchPlaces", () => {
  it("holds every typed word in any order, newest first, and a message that was sent again once", () => {
    const lines = ["run the tests", "why does it fail", "run the tests", "tests: run all"];
    expect(historySearchPlaces(lines, "TESTS run")).toEqual([3, 2]);
    expect(historySearchPlaces(lines, "nope")).toEqual([]);
  });

  it("keeps two messages that read the same when each holds a paste of its own", () => {
    for (const token of ["look at [300 pasted lines]", "look at [1,200 pasted letters #2]", "look at [pasted 300 lines — sent in full]"])
      expect(historySearchPlaces([token, token], "look")).toEqual([1, 0]);
  });
});
