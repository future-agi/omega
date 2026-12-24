import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import stringWidth from "string-width";
import {
  Composer,
  applyComposerKey,
  composerViewport,
  composerVisualLines,
  type ComposerKey,
} from "./Composer.js";
import { defaultTuiTheme } from "../theme.js";
import { collapsePaste, pastePlaceholderSpans } from "../paste-collapse.js";

function k(partial: Partial<ComposerKey> = {}): ComposerKey {
  return {
    return: false,
    shift: false,
    backspace: false,
    delete: false,
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    ctrl: false,
    meta: false,
    tab: false,
    escape: false,
    ...partial,
  };
}

const up = k({ upArrow: true });
const down = k({ downArrow: true });

describe("combining marks take no cells (Hebrew, Arabic, Indic)", () => {
  it.each([
    ["Hebrew point", "בְ"],
    ["Arabic fatha", "بَ"],
    ["Devanagari vowel sign", "कि"],
    ["Bengali vowel sign", "কি"],
  ])("%s: 60 clusters fit a 60-cell row", (_name, cluster) => {
    const draft = cluster.repeat(60);
    expect(stringWidth(draft)).toBe(60);
    expect(composerVisualLines(draft, 0, 60).map((l) => l.text)).toEqual([draft]);
  });
});

describe("↑/↓ inside a soft-wrapped line move one row", () => {
  const line = "a".repeat(25); // 3 rows at width 10: 10 + 10 + 5

  it("↑ on the last wrapped row moves to the row above, not to history", () => {
    const r = applyComposerKey(
      { value: line, historyIndex: 0, cursor: 25 },
      "",
      up,
      ["older"],
      [],
      { wrapWidth: 10 },
    );
    expect(r.value).toBe(line);
    expect(r.historyIndex).toBe(0);
    expect(r.cursor).toBe(15);
  });

  it("↑ keeps the display column", () => {
    const r = applyComposerKey(
      { value: line, historyIndex: 0, cursor: 13 },
      "",
      up,
      ["older"],
      [],
      { wrapWidth: 10 },
    );
    expect(r.cursor).toBe(3);
  });

  it("↑ on the first row still recalls history", () => {
    const r = applyComposerKey({ value: line, historyIndex: 0, cursor: 4 }, "", up, ["older"], [], {
      wrapWidth: 10,
    });
    expect(r.value).toBe("older");
    expect(r.historyIndex).toBe(1);
  });

  it("↑ from the caret row after an exactly full row lands on that row", () => {
    const full = "a".repeat(20);
    const r = applyComposerKey(
      { value: full, historyIndex: 0, cursor: 20 },
      "",
      up,
      ["older"],
      [],
      { wrapWidth: 10 },
    );
    expect(r.value).toBe(full);
    expect(r.cursor).toBe(10);
  });

  it("↑ never lands on the end of a full row (that index draws on the next row)", () => {
    const text = "a".repeat(10) + "bbbbb";
    const r = applyComposerKey({ value: text, historyIndex: 0, cursor: 15 }, "", up, [], [], {
      wrapWidth: 10,
    });
    expect(r.cursor).toBe(5);
    // "aaaaaaaaa" (9 cells) then "\u4f60bbbbbbb" (9 cells): column 9 is past the first row's end.
    const wide = "a".repeat(9) + "\u4f60" + "b".repeat(7);
    const r2 = applyComposerKey(
      { value: wide, historyIndex: 0, cursor: wide.length },
      "",
      up,
      [],
      [],
      { wrapWidth: 10 },
    );
    expect(r2.cursor).toBe(8);
  });

  it("↓ on a wrapped row moves to the row below, not to the next history entry", () => {
    const r = applyComposerKey(
      { value: line, historyIndex: 2, cursor: 3 },
      "",
      down,
      ["x", "y"],
      [],
      { wrapWidth: 10 },
    );
    expect(r.value).toBe(line);
    expect(r.historyIndex).toBe(2);
    expect(r.cursor).toBe(13);
    const last = applyComposerKey({ value: line, historyIndex: 0, cursor: 18 }, "", down, [], [], {
      wrapWidth: 10,
    });
    expect(last.cursor).toBe(25);
  });

  it("works on a wrapped line below an explicit newline", () => {
    const text = "top\n" + line;
    const r = applyComposerKey(
      { value: text, historyIndex: 0, cursor: text.length },
      "",
      up,
      [],
      [],
      { wrapWidth: 10 },
    );
    expect(r.cursor).toBe(4 + 15);
  });

  it("↑/↓ across a newline move to the adjacent wrapped row at the same column", () => {
    const text = `${"a".repeat(25)}\nbbbbb`;
    const opts = { wrapWidth: 10 };
    expect(
      applyComposerKey({ value: text, historyIndex: 0, cursor: 29 }, "", up, [], [], opts).cursor,
    ).toBe(23);
    expect(
      applyComposerKey({ value: text, historyIndex: 0, cursor: 23 }, "", down, [], [], opts).cursor,
    ).toBe(29);
    const long = `ab\n${"c".repeat(25)}`;
    expect(
      applyComposerKey({ value: long, historyIndex: 0, cursor: 1 }, "", down, [], [], opts).cursor,
    ).toBe(4);
  });

  it("a caret at a line's end stays at the end of the line it moves to", () => {
    const text = `abcdefgh\nxy`;
    expect(
      applyComposerKey({ value: text, historyIndex: 0, cursor: 11 }, "", up, [], [], {
        wrapWidth: 10,
      }).cursor,
    ).toBe(8);
    expect(
      applyComposerKey({ value: "xy\nabcdefgh", historyIndex: 0, cursor: 2 }, "", down, [], [], {
        wrapWidth: 10,
      }).cursor,
    ).toBe(11);
  });

  it("without a wrap width the old logical-line rule holds", () => {
    const r = applyComposerKey({ value: line, historyIndex: 0, cursor: 25 }, "", up, ["older"], []);
    expect(r.value).toBe("older");
  });
});

describe("↑/↓ never leave the caret inside a paste token", () => {
  const token = collapsePaste(
    Array.from({ length: 9 }, (_, i) => `p${i}`).join("\n"),
    "",
  )!.placeholder;
  // At width 20 the token (15 … 15 + token.length) starts on row 0 and runs across rows 1 and 2.
  const wrapped = `${"x".repeat(15)}${token}${"y".repeat(20)}`;
  const span = pastePlaceholderSpans(wrapped)[0]!;
  const inside = (c: number): boolean => c > span.start && c < span.end;

  it("↓ into a token on a wrapped row lands after it", () => {
    const r = applyComposerKey({ value: wrapped, historyIndex: 0, cursor: 3 }, "", down, [], [], {
      wrapWidth: 20,
    });
    expect(r.cursor).toBe(span.end);
  });

  it("↑ into a token on a wrapped row lands before it", () => {
    const r = applyComposerKey(
      { value: wrapped, historyIndex: 0, cursor: wrapped.length - 2 },
      "",
      up,
      [],
      [],
      {
        wrapWidth: 20,
      },
    );
    expect(r.cursor).toBe(span.start);
  });

  it("repeated ↓ then ↑ always move, never stop inside the token, and still reach history", () => {
    for (const [key, from, edge] of [
      [down, 0, "newer"],
      [up, wrapped.length, "older"],
    ] as const) {
      let state = { value: wrapped, historyIndex: 0, cursor: from };
      for (let step = 0; step < 10; step += 1) {
        const r = applyComposerKey(state, "", key, ["older"], [], { wrapWidth: 20 });
        if (r.value !== wrapped || r.cursor === state.cursor) break;
        expect(inside(r.cursor)).toBe(false);
        state = { value: r.value, historyIndex: r.historyIndex, cursor: r.cursor };
      }
      const last = applyComposerKey(state, "", key, ["older"], [], { wrapWidth: 20 });
      if (edge === "older") expect(last.value).toBe("older");
      else expect(last.cursor).toBe(state.cursor);
    }
  });

  it("text typed after ↓ keeps the token whole", () => {
    const moved = applyComposerKey(
      { value: wrapped, historyIndex: 0, cursor: 3 },
      "",
      down,
      [],
      [],
      { wrapWidth: 20 },
    );
    const typed = applyComposerKey(
      { value: wrapped, historyIndex: 0, cursor: moved.cursor },
      "Z",
      k(),
      [],
      [],
      {
        wrapWidth: 20,
      },
    );
    expect(typed.value).toContain(token);
    expect(pastePlaceholderSpans(typed.value)).toHaveLength(1);
  });

  it("↑/↓ across a newline (no wrap width) snap the same way", () => {
    const value = `abcdef\n${token}\nabcdef`;
    const spans = pastePlaceholderSpans(value)[0]!;
    expect(applyComposerKey({ value, historyIndex: 0, cursor: 3 }, "", down, [], []).cursor).toBe(
      spans.end,
    );
    expect(
      applyComposerKey({ value, historyIndex: 0, cursor: value.length - 3 }, "", up, [], []).cursor,
    ).toBe(spans.start);
  });
});

describe("↑ at the oldest history entry", () => {
  it("leaves the recalled entry and the cursor alone", () => {
    const entry = "line1\nline2";
    const r = applyComposerKey({ value: entry, historyIndex: 1, cursor: 2 }, "", up, [entry]);
    expect(r.value).toBe(entry);
    expect(r.historyIndex).toBe(1);
    expect(r.cursor).toBe(2);
  });
});

describe("composerViewport", () => {
  it("shows everything that fits", () => {
    expect(composerViewport(5, 4, 0, 10)).toEqual({ start: 0, end: 5 });
  });

  it("keeps the cursor row inside the window and leaves room for the more-lines", () => {
    expect(composerViewport(25, 24, 0, 10)).toEqual({ start: 17, end: 25 });
    expect(composerViewport(25, 0, 17, 10)).toEqual({ start: 0, end: 8 });
  });

  it("does not scroll while the cursor stays inside the window", () => {
    expect(composerViewport(25, 12, 10, 10)).toEqual({ start: 10, end: 18 });
  });
});

function Tall(props: { readonly initial: string; readonly maxRows: number }) {
  const [value, setValue] = useState(props.initial);
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={() => {}}
      maxRows={props.maxRows}
    />
  );
}

describe("a draft taller than the composer's rows", () => {
  const draft = Array.from({ length: 25 }, (_, i) => `ln${String(i + 1).padStart(2, "0")}`).join(
    "\n",
  );

  it("scrolls with the cursor and keeps the box borders, the whole composer inside maxRows", async () => {
    const { stdin, lastFrame } = render(<Tall initial={draft} maxRows={11} />);
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("ln25");
      expect(frame.split("\n").length).toBeLessThanOrEqual(11);
    });
    let frame = lastFrame() ?? "";
    expect(frame).not.toContain("ln01");
    expect(frame).toMatch(/↑ \d+ more lines/);
    expect(frame).toContain("╭");
    for (let i = 0; i < 24; i += 1) {
      stdin.write("\u001b[A");
      await new Promise((r) => setTimeout(r, 10));
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("ln01"));
    frame = lastFrame() ?? "";
    expect(frame).not.toContain("ln25");
    expect(frame).toMatch(/↓ \d+ more lines/);
    expect(frame).toContain("╭");
    expect(frame.split("\n").length).toBeLessThanOrEqual(11);
  });
});

function WithHistory(props: {
  readonly history: readonly string[];
  readonly onSubmit: (v: string) => void;
}) {
  const [value, setValue] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={props.onSubmit}
      history={props.history}
    />
  );
}

describe("↑ past the oldest history entry (rendered)", () => {
  it("keeps the cursor on the entry's first line", async () => {
    const submitted: string[] = [];
    const { stdin } = render(
      <WithHistory history={["line1\nline2"]} onSubmit={(v) => submitted.push(v)} />,
    );
    for (const chunk of ["\u001b[A", "\u001b[A", "\u001b[A", "Z", "\r"]) {
      stdin.write(chunk);
      await new Promise((r) => setTimeout(r, 30));
    }
    await vi.waitFor(() => expect(submitted).toEqual(["line1Z\nline2"]));
  });
});
