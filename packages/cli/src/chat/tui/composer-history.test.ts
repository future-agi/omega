import { describe, expect, it } from "vitest";
import {
  createComposerHistory,
  record,
  undo,
  redo,
  DEFAULT_COMPOSER_HISTORY_MAX,
  type ComposerSnapshot
} from "./composer-history.js";

const snap = (value: string, cursor = value.length): ComposerSnapshot => ({ value, cursor });

describe("composer-history (W4-06 — pure undo/redo stack)", () => {
  it("starts empty; undo/redo on an empty history are no-ops", () => {
    const h = createComposerHistory();
    expect(h.past).toEqual([]);
    expect(h.future).toEqual([]);
    expect(h.max).toBe(DEFAULT_COMPOSER_HISTORY_MAX);
    expect(undo(h, snap("live"))).toBeUndefined();
    expect(redo(h, snap("live"))).toBeUndefined();
  });

  it("undo restores the recorded prior state (value + cursor)", () => {
    // Draft "" → typed "ab": record the pre-edit "" before landing "ab".
    const h = record(createComposerHistory(), snap("", 0));
    const step = undo(h, snap("ab"));
    expect(step).toBeDefined();
    expect(step!.snapshot).toEqual({ value: "", cursor: 0 });
    // The live state ("ab") is now redo-able.
    expect(step!.history.past).toEqual([]);
    expect(step!.history.future).toEqual([{ value: "ab", cursor: 2 }]);
  });

  it("redo re-applies the state that was undone away from", () => {
    let h = record(createComposerHistory(), snap("", 0));
    const u = undo(h, snap("ab"))!;
    h = u.history; // now at "" with "ab" in future
    const r = redo(h, snap("", 0))!;
    expect(r.snapshot).toEqual({ value: "ab", cursor: 2 });
    expect(r.history.future).toEqual([]);
    expect(r.history.past).toEqual([{ value: "", cursor: 0 }]);
  });

  it("walks multiple steps back and forward in order", () => {
    let h = createComposerHistory();
    h = record(h, snap("")); // prior to "a"
    h = record(h, snap("a")); // prior to "ab"
    h = record(h, snap("ab")); // prior to "abc"; live = "abc"
    let cur = snap("abc");

    const u1 = undo(h, cur)!; // → "ab"
    expect(u1.snapshot.value).toBe("ab");
    const u2 = undo(u1.history, u1.snapshot)!; // → "a"
    expect(u2.snapshot.value).toBe("a");
    const u3 = undo(u2.history, u2.snapshot)!; // → ""
    expect(u3.snapshot.value).toBe("");
    expect(undo(u3.history, u3.snapshot)).toBeUndefined(); // bottom of the stack

    const r1 = redo(u3.history, u3.snapshot)!; // → "a"
    expect(r1.snapshot.value).toBe("a");
    const r2 = redo(r1.history, r1.snapshot)!; // → "ab"
    expect(r2.snapshot.value).toBe("ab");
    const r3 = redo(r2.history, r2.snapshot)!; // → "abc"
    expect(r3.snapshot.value).toBe("abc");
    expect(redo(r3.history, r3.snapshot)).toBeUndefined();
    cur = r3.snapshot;
    expect(cur.value).toBe("abc");
  });

  it("a fresh edit after an undo clears the redo branch (linear history)", () => {
    let h = record(createComposerHistory(), snap("")); // prior to "a"; live "a"
    const u = undo(h, snap("a"))!; // → "", future = ["a"]
    h = u.history;
    expect(h.future.length).toBe(1);
    // Now the user types instead of redoing: record the current "" before the new edit.
    h = record(h, snap(""));
    expect(h.future).toEqual([]); // redo branch discarded
  });

  it("bounds the undo depth to the cap (oldest dropped)", () => {
    let h = createComposerHistory(3);
    for (const v of ["a", "b", "c", "d", "e"]) {
      h = record(h, snap(v));
    }
    expect(h.past.length).toBe(3);
    expect(h.past.map((s) => s.value)).toEqual(["c", "d", "e"]); // "a","b" evicted
  });

  it("floors a nonsensical cap to 1", () => {
    const h = createComposerHistory(0);
    expect(h.max).toBe(1);
  });

  it("undoes a paste-collapse token as ONE atomic step (not char-by-char)", () => {
    const token = "[pasted 8 lines — sent in full]";
    // The paste is a single keystroke → a single record of the pre-paste "".
    const h = record(createComposerHistory(), snap("", 0));
    const step = undo(h, snap(token))!;
    expect(step.snapshot.value).toBe(""); // the whole token vanished in one undo
    const back = redo(step.history, snap("", 0))!;
    expect(back.snapshot.value).toBe(token); // and returns whole on redo
  });

  it("is immutable — record/undo return fresh histories", () => {
    const base = createComposerHistory();
    const recorded = record(base, snap("x"));
    expect(base.past).toEqual([]);
    expect(recorded.past.length).toBe(1);
    expect(recorded).not.toBe(base);
  });
});
