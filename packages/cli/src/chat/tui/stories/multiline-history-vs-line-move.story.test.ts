/**
 * Story: a person writes a multiline draft, uses ↑ to fix an earlier line, then
 * recalls a multiline history entry and still moves between its lines.
 *
 * Unit tests cover "↑ in a multiline draft moves lines" and "↑ on the first line
 * loads history" as isolated cases. This walk includes a recalled multiline entry.
 */
import { describe, expect, it } from "vitest";
import { applyComposerKey, type ComposerKeyResult } from "../components/Composer.js";
import { composerKey } from "./story-helpers.js";

const noKeys = composerKey();
const up = composerKey({ upArrow: true });
const down = composerKey({ downArrow: true });
const shiftReturn = composerKey({ return: true, shift: true });

function step(
  state: { value: string; historyIndex: number; cursor?: number },
  input: string,
  key: ReturnType<typeof composerKey>,
  history: readonly string[]
): ComposerKeyResult {
  return applyComposerKey(state, input, key, history);
}

function lineAtCursor(value: string, cursor: number): number {
  return value.slice(0, cursor).split("\n").length;
}

describe("story: multiline draft vs history recall", () => {
  const history = ["older one-liner", "line A\nline B\nline C"] as const;

  it("Option/Shift+Enter then ↑ fixes the previous line instead of wiping the draft", () => {
    let s = step({ value: "", historyIndex: 0, cursor: 0 }, "first line", noKeys, history);
    s = step(s, "", shiftReturn, history);
    s = step(s, "second line", noKeys, history);
    s = step(s, "", shiftReturn, history);
    s = step(s, "third line", noKeys, history);

    expect(s.value).toBe("first line\nsecond line\nthird line");
    expect(s.historyIndex).toBe(0);
    expect(lineAtCursor(s.value, s.cursor ?? s.value.length)).toBe(3);

    s = step(s, "", up, history);
    expect(s.value).toBe("first line\nsecond line\nthird line");
    expect(s.historyIndex).toBe(0);
    expect(lineAtCursor(s.value, s.cursor ?? 0)).toBe(2);

    s = step(s, "", up, history);
    expect(s.historyIndex).toBe(0);
    expect(lineAtCursor(s.value, s.cursor ?? 0)).toBe(1);
    expect(s.value).toBe("first line\nsecond line\nthird line");
  });

  it("↑ on the first draft line recalls history, then ↑ inside that multiline moves lines", () => {
    const draft = "first line\nsecond line\nthird line";
    let s = step({ value: draft, historyIndex: 0, cursor: 5 }, "", up, history);
    expect(s.value).toBe("line A\nline B\nline C");
    expect(s.historyIndex).toBe(1);

    // Recalled multiline: cursor parks at the end (last line). Next ↑ must move to
    // line B, not wipe the entry by loading the older one-liner.
    s = step(s, "", up, history);
    expect(s.value).toBe("line A\nline B\nline C");
    expect(s.historyIndex).toBe(1);
    expect(lineAtCursor(s.value, s.cursor ?? 0)).toBe(2);
  });

  it("↓ while browsing a multiline history entry leaves history, it does not move to the next line", () => {
    let s = step({ value: "", historyIndex: 0, cursor: 0 }, "", up, history);
    expect(s.value).toBe("line A\nline B\nline C");
    expect(s.historyIndex).toBe(1);

    s = step(s, "", down, history);
    expect(s.historyIndex).toBe(0);
    expect(s.value).toBe("");
  });

  it("a printable edit after recalling multiline history unlocks line-move again", () => {
    let s = step({ value: "", historyIndex: 0, cursor: 0 }, "", up, history);
    expect(s.historyIndex).toBe(1);
    expect(s.value).toBe("line A\nline B\nline C");

    s = step(s, "x", noKeys, history);
    expect(s.historyIndex).toBe(0);
    expect(s.value).toBe("line A\nline B\nline Cx");

    s = step(s, "", up, history);
    expect(s.historyIndex).toBe(0);
    expect(s.value).toBe("line A\nline B\nline Cx");
    expect(lineAtCursor(s.value, s.cursor ?? 0)).toBe(2);
  });
});
