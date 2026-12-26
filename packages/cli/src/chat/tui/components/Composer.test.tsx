import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { pasteMarkers } from "../paste-markers.js";
import { MENTION_LIST_TYPE_AHEAD_MS, Composer, applyComposerKey, composerLineRuns, composerVisualLines, pasteChunkText, type ComposerKey } from "./Composer.js";
import type { SlashMenuEntry } from "./SlashMenu.js";
import { defaultTuiTheme, plainTuiTheme, type TuiTheme } from "../theme.js";
import type { ChatCompletionListPathEntries, ChatCompletionPathEntry } from "../../input-completion.js";
import { MENTION_LIST_PAGE } from "../../mention-folder.js";

/** Build a fully-populated ComposerKey with everything off, then override the pressed flags. */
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
    ...partial
  };
}

const noKeys = k();

describe("composerVisualLines (S10 — width-aware wrap + hanging indent)", () => {
  it("no wrap when width <= 0 (one visual line per logical line)", () => {
    expect(composerVisualLines("hello world", 0, 0).map((l) => l.text)).toEqual(["hello world"]);
    expect(composerVisualLines("a\nb", 0, 0).map((l) => l.text)).toEqual(["a", "b"]);
  });

  it("hard-wraps a long unbroken line into width-sized visual lines", () => {
    expect(composerVisualLines("abcdefghij", 0, 4).map((l) => l.text)).toEqual(["abcd", "efgh", "ij"]);
  });

  it("maps the cursor to the right visual line + column", () => {
    // cursor at index 6 of "abcdefghij" with width 4 → 2nd chunk ("efgh"), col 2 (after 'ef')
    const lines = composerVisualLines("abcdefghij", 6, 4);
    const withCursor = lines.findIndex((l) => l.cursorCol !== undefined);
    expect(withCursor).toBe(1);
    expect(lines[1]!.cursorCol).toBe(2);
  });

  it("puts the cursor on a fresh visual line at the end of an exactly-full line", () => {
    // "abcd" width 4, cursor at end (4) → a trailing empty visual line with the cursor at col 0
    const lines = composerVisualLines("abcd", 4, 4);
    expect(lines.map((l) => l.text)).toEqual(["abcd", ""]);
    expect(lines[1]!.cursorCol).toBe(0);
  });

  it("wraps each logical line independently (newlines respected)", () => {
    expect(composerVisualLines("abcdef\nxy", 0, 4).map((l) => l.text)).toEqual(["abcd", "ef", "xy"]);
  });

  it("wraps CJK by display cells, not UTF-16 length (each ideograph is 2 cells)", () => {
    const cjk = "\u4f60\u597d\u4e16\u754c";
    expect(composerVisualLines(cjk, 0, 4).map((l) => l.text)).toEqual(["\u4f60\u597d", "\u4e16\u754c"]);
    const lines = composerVisualLines(cjk, 2, 4);
    const withCursor = lines.findIndex((l) => l.cursorCol !== undefined);
    expect(withCursor).toBe(1);
    expect(lines[1]!.cursorCol).toBe(0);
  });
  it("renders mixed RTL text visually while preserving the logical cursor", () => {
    vi.stubEnv("OMEGA_TUI_BIDI", "on");
    const lines = composerVisualLines("ab שלום cd", 3, 0);
    expect(lines[0]!.text).toBe("ab םולש cd");
    expect(lines[0]!.cursorCol).toBe(7);
    vi.unstubAllEnvs();
  });
});

describe("applyComposerKey (pure reducer)", () => {
  it("appends a printable character", () => {
    const r = applyComposerKey({ value: "ab", historyIndex: 0 }, "c", noKeys, []);
    expect(r.value).toBe("abc");
    expect(r.submit).toBeUndefined();
  });

  it("appends a space", () => {
    const r = applyComposerKey({ value: "hi", historyIndex: 0 }, " ", noKeys, []);
    expect(r.value).toBe("hi ");
  });

  it("appends multi-character (pasted) printable input", () => {
    const r = applyComposerKey({ value: "", historyIndex: 0 }, "hello", noKeys, []);
    expect(r.value).toBe("hello");
  });

  it("ignores empty / control-only input", () => {
    expect(applyComposerKey({ value: "x", historyIndex: 0 }, "", noKeys, []).value).toBe("x");
    expect(applyComposerKey({ value: "x", historyIndex: 0 }, "", noKeys, []).value).toBe("x");
  });

  it("removes the last character on backspace", () => {
    const r = applyComposerKey({ value: "abc", historyIndex: 0 }, "", k({ backspace: true }), []);
    expect(r.value).toBe("ab");
  });

  it("ignores App-owned Ctrl combos (Ctrl-C / Ctrl-X / Ctrl-P) — no stray char inserted", () => {
    // Regression: App's global handler owns Ctrl-C (interrupt), Ctrl-X (sessions), Ctrl-P (palette). The
    // composer must NOT also insert the letter (the dual-useInput bug left a "c"/"x"/"p" in the buffer).
    for (const ch of ["c", "x", "p"]) {
      const r = applyComposerKey({ value: "hi", historyIndex: 0, cursor: 2 }, ch, k({ ctrl: true }), []);
      expect(r.value).toBe("hi");
      expect(r.submit).toBeUndefined();
    }
  });

  it("still honors the composer's OWN Ctrl combos (A/E/W/K/U) after the ctrl bail", () => {
    expect(applyComposerKey({ value: "one two", historyIndex: 0, cursor: 7 }, "k", k({ ctrl: true }), []).value).toBe("one two"); // K at EOL = no-op
    expect(applyComposerKey({ value: "one two", historyIndex: 0, cursor: 4 }, "k", k({ ctrl: true }), []).value).toBe("one "); // K mid = kill to EOL
    expect(applyComposerKey({ value: "one two", historyIndex: 0, cursor: 7 }, "w", k({ ctrl: true }), []).value).toBe("one "); // W = del word
  });

  it("the delete key erases BACKWARD like backspace (Ink 6 reports the Mac Backspace key as key.delete)", () => {
    // Regression guard: Ink 6 maps the physical Backspace key (DEL/\x7f) to key.delete, so treating delete
    // as a forward-delete made the erase key a no-op at end-of-line on macOS. Both must delete backward.
    const end = applyComposerKey({ value: "abc", historyIndex: 0, cursor: 3 }, "", k({ delete: true }), []);
    expect(end.value).toBe("ab"); // at end-of-line the erase key removes the previous char
    expect(end.cursor).toBe(2);
    const mid = applyComposerKey({ value: "abc", historyIndex: 0, cursor: 2 }, "", k({ delete: true }), []);
    expect(mid.value).toBe("ac"); // cursor-aware: removes the char before the cursor, mid-line
    expect(mid.cursor).toBe(1);
  });

  it("Delete erases after the cursor: a character, a whole paste token, or with Ctrl or Alt a word", () => {
    const press = (value: string, cursor: number, over: Partial<ComposerKey> = {}) =>
      applyComposerKey({ value, historyIndex: 0, cursor }, "", k({ delete: true, forwardDelete: true, ...over }), []);
    expect(press("abc", 1)).toMatchObject({ value: "ac", cursor: 1 });
    expect(press("a👩‍💻b", 1)).toMatchObject({ value: "ab", cursor: 1 });
    expect(press("a\nb", 1)).toMatchObject({ value: "ab", cursor: 1 });
    expect(press("abc", 3)).toMatchObject({ value: "abc", cursor: 3 });
    expect(press("", 0)).toMatchObject({ value: "", cursor: 0 });
    const token = "[pasted 300 lines — sent in full]";
    expect(press(`see ${token} now`, 4)).toMatchObject({ value: "see  now", cursor: 4 });
    // Ctrl+Delete used to erase everything BEFORE the cursor.
    for (const over of [{ ctrl: true }, { meta: true }]) {
      expect(press("one two three", 4, over)).toMatchObject({ value: "one  three", cursor: 4, killed: "two" });
      expect(press("one two", 7, over)).toMatchObject({ value: "one two", cursor: 7 });
    }
  });

  it("backspace on empty value is a no-op", () => {
    const r = applyComposerKey({ value: "", historyIndex: 0 }, "", k({ backspace: true }), []);
    expect(r.value).toBe("");
    expect(r.submit).toBeUndefined();
  });

  it("submits on Return and signals a clear", () => {
    const r = applyComposerKey({ value: "do a thing", historyIndex: 0 }, "", k({ return: true }), []);
    expect(r.submit).toBe("do a thing");
    expect(r.value).toBe("");
  });

  it("inserts a newline on shift+Return instead of submitting", () => {
    const r = applyComposerKey({ value: "line one", historyIndex: 0 }, "", k({ return: true, shift: true }), []);
    expect(r.value).toBe("line one\n");
    expect(r.submit).toBeUndefined();
  });

  it("honors re-bound newline and submit chords, including Enter versus Ctrl-Enter", () => {
    const newline = { ctrl: false, meta: false, input: "enter" } as const;
    const submit = { ctrl: true, meta: false, input: "enter" } as const;
    const options = { newlineBinding: newline, submitBinding: submit };
    const lineBreak = applyComposerKey({ value: "first", historyIndex: 0 }, "", k({ return: true }), [], [], options);
    expect(lineBreak.value).toBe("first\n");
    expect(lineBreak.submit).toBeUndefined();
    const sent = applyComposerKey({ value: "second", historyIndex: 0 }, "", k({ return: true, ctrl: true }), [], [], options);
    expect(sent.value).toBe("");
    expect(sent.submit).toBe("second");
  });

  it("uses a custom control chord for newline", () => {
    const r = applyComposerKey(
      { value: "line one", historyIndex: 0 },
      "o",
      k({ ctrl: true }),
      [],
      [],
      { newlineBinding: { ctrl: true, meta: false, input: "o" } }
    );
    expect(r.value).toBe("line one\n");
    expect(r.submit).toBeUndefined();
  });

  it("inserts a newline on Return when the value ends with a backslash", () => {
    const r = applyComposerKey({ value: "keep going\\", historyIndex: 0 }, "", k({ return: true }), []);
    expect(r.value).toBe("keep going\\\n");
    expect(r.submit).toBeUndefined();
  });

  it("clears the line on Ctrl+U", () => {
    const r = applyComposerKey({ value: "throw this away", historyIndex: 0 }, "u", k({ ctrl: true }), []);
    expect(r.value).toBe("");
  });

  describe("history cycling", () => {
    const history = ["first", "second", "third"] as const;

    it("Up walks from newest to oldest", () => {
      const up1 = applyComposerKey({ value: "", historyIndex: 0 }, "", k({ upArrow: true }), history);
      expect(up1.value).toBe("third");
      expect(up1.historyIndex).toBe(1);

      const up2 = applyComposerKey({ value: up1.value, historyIndex: up1.historyIndex }, "", k({ upArrow: true }), history);
      expect(up2.value).toBe("second");
      expect(up2.historyIndex).toBe(2);

      const up3 = applyComposerKey({ value: up2.value, historyIndex: up2.historyIndex }, "", k({ upArrow: true }), history);
      expect(up3.value).toBe("first");
      expect(up3.historyIndex).toBe(3);
    });

    it("Up clamps at the oldest entry", () => {
      const r = applyComposerKey({ value: "first", historyIndex: 3 }, "", k({ upArrow: true }), history);
      expect(r.value).toBe("first");
      expect(r.historyIndex).toBe(3);
    });

    it("Down walks back toward the live (empty) line", () => {
      const down = applyComposerKey({ value: "second", historyIndex: 2 }, "", k({ downArrow: true }), history);
      expect(down.value).toBe("third");
      expect(down.historyIndex).toBe(1);

      const live = applyComposerKey({ value: down.value, historyIndex: down.historyIndex }, "", k({ downArrow: true }), history);
      expect(live.value).toBe("");
      expect(live.historyIndex).toBe(0);
    });

    it("Up with no history is a no-op", () => {
      const r = applyComposerKey({ value: "typed", historyIndex: 0 }, "", k({ upArrow: true }), []);
      expect(r.value).toBe("typed");
      expect(r.historyIndex).toBe(0);
    });

    it("typing after navigating history resets the history cursor", () => {
      const r = applyComposerKey({ value: "third", historyIndex: 1 }, "x", noKeys, history);
      expect(r.value).toBe("thirdx");
      expect(r.historyIndex).toBe(0);
    });
  });

  it("Up/Down move between lines in a multiline draft instead of loading history", () => {
    const draft = "first line\nsecond line";
    const history = ["older prompt"] as const;
    const up = applyComposerKey(
      { value: draft, historyIndex: 0, cursor: draft.length },
      "",
      k({ upArrow: true }),
      history
    );
    expect(up.value).toBe(draft);
    expect(up.historyIndex).toBe(0);
    expect(up.cursor).toBe("first line".length);
    const down = applyComposerKey(up, "", k({ downArrow: true }), history);
    expect(down.value).toBe(draft);
    expect(down.cursor).toBe(draft.length);
  });

  it("Up on the first line of a draft still walks history", () => {
    const r = applyComposerKey(
      { value: "first line\nsecond", historyIndex: 0, cursor: 5 },
      "",
      k({ upArrow: true }),
      ["older prompt"]
    );
    expect(r.value).toBe("older prompt");
    expect(r.historyIndex).toBe(1);
  });

  it("Up inside a recalled multiline history entry moves lines instead of jumping older", () => {
    const recalled = "line one\nline two";
    const up = applyComposerKey(
      { value: recalled, historyIndex: 1, cursor: recalled.length },
      "",
      k({ upArrow: true }),
      ["older prompt", recalled]
    );
    expect(up.value).toBe(recalled);
    expect(up.historyIndex).toBe(1);
    expect(up.cursor).toBe("line one".length);
  });

  it("Down on the last line of a live draft is a no-op (does not clear the text)", () => {
    const draft = "first\nsecond";
    const r = applyComposerKey(
      { value: draft, historyIndex: 0, cursor: draft.length },
      "",
      k({ downArrow: true }),
      ["older"]
    );
    expect(r.value).toBe(draft);
    expect(r.historyIndex).toBe(0);
    expect(r.cursor).toBe(draft.length);
  });

  it("inserts a composed IME character even when the terminal sets meta", () => {
    const composed = "\u3042";
    const r = applyComposerKey({ value: "hi", historyIndex: 0, cursor: 2 }, composed, k({ meta: true }), []);
    expect(r.value).toBe(`hi${composed}`);
    expect(r.cursor).toBe(3);
  });

  it("inserts CJK / Hangul / emoji composition runs with meta set, without submitting", () => {
    const runs = ["\u65e5\u672c\u8a9e", "\ud55c\uae00", "\ud83d\udc4d"];
    for (const run of runs) {
      const r = applyComposerKey({ value: "", historyIndex: 0, cursor: 0 }, run, k({ meta: true }), []);
      expect(r.value).toBe(run);
      expect(r.submit).toBeUndefined();
    }
  });

  it("inserts a committed CJK IME run (the whole word, not one code point)", () => {
    const word = "\u65e5\u672c\u8a9e";
    const r = applyComposerKey({ value: "", historyIndex: 0, cursor: 0 }, word, k({ meta: true }), []);
    expect(r.value).toBe(word);
    expect(r.cursor).toBe(word.length);
  });

  it("inserts Hangul IME commits with meta set", () => {
    const hangul = "\ud55c\uae00";
    const r = applyComposerKey({ value: "x", historyIndex: 0, cursor: 1 }, hangul, k({ meta: true }), []);
    expect(r.value).toBe(`x${hangul}`);
  });

  it("still ignores Option+ASCII (App owns those chords)", () => {
    const r = applyComposerKey({ value: "hi", historyIndex: 0, cursor: 2 }, ",", k({ meta: true }), []);
    expect(r.value).toBe("hi");
  });

  it("Option/Alt+Return inserts a newline instead of submitting", () => {
    const r = applyComposerKey({ value: "line", historyIndex: 0, cursor: 4 }, "", k({ return: true, meta: true }), []);
    expect(r.value).toBe("line\n");
    expect(r.submit).toBeUndefined();
  });

  it("Esc is a no-op in the reducer (idle clear / busy cancel live in App)", () => {
    const r = applyComposerKey({ value: "keep me", historyIndex: 0, cursor: 7 }, "", k({ escape: true }), []);
    expect(r.value).toBe("keep me");
    expect(r.submit).toBeUndefined();
  });

  it("Up/Down on CJK lines preserve visual column, not UTF-16 index", () => {
    const cjk = "\u4f60\u597d";
    const draft = `${cjk}\nabcd`;
    const up = applyComposerKey(
      { value: draft, historyIndex: 0, cursor: draft.length },
      "",
      k({ upArrow: true }),
      []
    );
    expect(up.value).toBe(draft);
    expect(up.cursor).toBe(cjk.length);
  });

  it("ignores left/right arrows, tab, escape and meta combos", () => {
    for (const key of [k({ leftArrow: true }), k({ rightArrow: true }), k({ tab: true }), k({ escape: true }), k({ meta: true })]) {
      const r = applyComposerKey({ value: "stable", historyIndex: 0 }, "", key, []);
      expect(r.value).toBe("stable");
      expect(r.submit).toBeUndefined();
    }
  });
});

describe("Composer (Ink render states)", () => {
  it("renders the placeholder (muted) when empty", () => {
    const { lastFrame } = render(
      <Composer theme={defaultTuiTheme} value="" onChange={() => {}} onSubmit={() => {}} placeholder="Ask anything…" />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("›");
    expect(frame).toContain("Ask anything…");
  });

  it("renders the hint row", () => {
    const { lastFrame } = render(
      <Composer theme={defaultTuiTheme} value="hi" onChange={() => {}} onSubmit={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("send");
    expect(frame).toContain("newline");
    expect(frame).toContain("history");
    expect(frame).toContain("stop");
  });

  it("renders a multiline value with the prompt only on the first line", () => {
    const { lastFrame } = render(
      <Composer theme={defaultTuiTheme} value={"first line\nsecond line"} onChange={() => {}} onSubmit={() => {}} />
    );
    const frame = lastFrame() ?? "";
    const rows = frame.split("\n");
    const firstRow = rows.find((r) => r.includes("first line")) ?? "";
    const secondRow = rows.find((r) => r.includes("second line")) ?? "";
    expect(firstRow).toContain("›");
    // The continuation line is indented and carries no prompt glyph. The input now sits inside a
    // rounded border, so the leading run is border + padding; assert the continuation indent survives.
    expect(secondRow).not.toContain("›");
    const lead = secondRow.slice(0, secondRow.indexOf("second line"));
    expect(lead).toMatch(/[│┃|]/);          // rendered inside the bordered input box
    expect(lead.endsWith("  ")).toBe(true); // the 2-space continuation indent is preserved
  });
});

/** Controlled wrapper so stdin keystrokes drive real value state, matching production wiring. */
function Harness(props: {
  onSubmit: (v: string) => void;
  initial?: string;
  commands?: readonly string[];
  commandEntries?: readonly { readonly name: string; readonly summary: string }[];
}) {
  const [value, setValue] = useState(props.initial ?? "");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={props.onSubmit}
      placeholder="type here"
      {...(props.commands !== undefined ? { commands: props.commands } : {})}
      {...(props.commandEntries !== undefined ? { commandEntries: props.commandEntries } : {})}
    />
  );
}

describe("Composer rendered states", () => {
  it("renders the placeholder when empty and the value (no placeholder) when typed", () => {
    const empty = render(<Composer theme={defaultTuiTheme} value="" onChange={() => {}} onSubmit={() => {}} placeholder="type here" />);
    expect(empty.lastFrame() ?? "").toContain("type here");
    const typed = render(<Composer theme={defaultTuiTheme} value="hi" onChange={() => {}} onSubmit={() => {}} placeholder="type here" />);
    const frame = typed.lastFrame() ?? "";
    expect(frame).toContain("hi");
    expect(frame).not.toContain("type here");
  });

  it("UI-G9: the footer hint becomes busy-aware while the agent is working", () => {
    const idle = render(<Composer theme={defaultTuiTheme} value="" onChange={() => {}} onSubmit={() => {}} />).lastFrame() ?? "";
    expect(idle).toContain("⏎ send");
    expect(idle).not.toContain("agent working");
    const busy = render(<Composer theme={defaultTuiTheme} value="" onChange={() => {}} onSubmit={() => {}} busy />).lastFrame() ?? "";
    expect(busy).toContain("agent working");
    expect(busy).toContain("queue next turn");
  });

  it("renders multiline value with continuation indentation", () => {
    const frame = render(<Composer theme={defaultTuiTheme} value={"line one\nline two"} onChange={() => {}} onSubmit={() => {}} />).lastFrame() ?? "";
    expect(frame).toContain("line one");
    expect(frame).toContain("line two");
  });
});

describe("Composer Home / End (rendered, every common terminal encoding)", () => {
  // flow-kill-yank-undo (f0027.5): 'abc' + Home + 'X' gave 'abcX' — Ink reports key.home / key.end,
  // and the composer had no branch for them.
  it.each([
    ["\u001b[H", "\u001b[F"], // xterm normal mode
    ["\u001bOH", "\u001bOF"], // xterm application-cursor mode
    ["\u001b[1~", "\u001b[4~"], // vt220 / tmux / screen
    ["\u001b[7~", "\u001b[8~"] // rxvt
  ])("Home %j then End %j move the cursor", async (home, end) => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("abc");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("abc"));
    // (The frame paints the cursor cell between characters, so the submitted line is the witness.)
    for (const chunk of [home, "X", end, "Y"]) {
      stdin.write(chunk);
      await new Promise((r) => setTimeout(r, 30));
    }
    await new Promise((r) => setTimeout(r, 60));
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["XabcY"]));
  });
});

describe("Composer with newline=enter and submit=ctrl+enter (rendered)", () => {
  const newline = { ctrl: false, meta: false, input: "enter" } as const;
  const submit = { ctrl: true, meta: false, input: "enter" } as const;
  function Rebound(props: { onSubmit: (v: string) => void }) {
    const [value, setValue] = useState("");
    return (
      <Composer theme={defaultTuiTheme} value={value} onChange={setValue} onSubmit={props.onSubmit} newlineBinding={newline} submitBinding={submit} />
    );
  }

  it.each([["kitty CSI-u", "\x1b[13;5u"], ["xterm modifyOtherKeys", "\x1b[27;5;13~"]])("%s Ctrl+Enter sends the draft", async (_name, chord) => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Rebound onSubmit={(v) => submitted.push(v)} />);
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    stdin.write(chord);
    await vi.waitFor(() => expect(submitted).toEqual(["hello"]));
    expect(lastFrame() ?? "").not.toContain("27;5;13");
  });

  it("plain Enter breaks the line, but a /command still runs so the keymap can always be reset", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Rebound onSubmit={(v) => submitted.push(v)} />);
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 60));
    expect(submitted).toEqual([]);
    const draft = render(<Rebound onSubmit={(v) => submitted.push(v)} />);
    draft.stdin.write("/keymap reset");
    await vi.waitFor(() => expect(draft.lastFrame() ?? "").toContain("/keymap reset"));
    draft.stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["/keymap reset"]));
  });

  it("with the default keymap a Kitty Ctrl+Enter still sends and never clears the draft", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    stdin.write("\x1b[13;5u");
    await vi.waitFor(() => expect(submitted).toEqual(["hello"]));
  });
});

describe("Composer type / IME / Enter (rendered)", () => {
  it("typing builds the visible draft and Enter submits it", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["hello"]));
  });

  it("CJK typing reaches the draft (no character loss)", async () => {
    const { stdin, lastFrame } = render(<Harness onSubmit={() => {}} />);
    stdin.write("\u4f60\u597d\u4e16\u754c");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("\u4f60\u597d\u4e16\u754c"));
  });

  it("xterm Shift+Enter CSI inserts a newline and does not submit or type the sequence", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("omega-shift-a");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-shift-a"));
    stdin.write("\x1b[27;2;13~");
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("omega-shift-a");
      expect(frame).not.toContain("[27;2;13~");
    });
    stdin.write("omega-shift-b");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-shift-b"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("omega-shift-a");
    expect(frame).toContain("omega-shift-b");
    expect(frame).not.toContain("[27;2;13~");
    expect(submitted).toEqual([]);
  });

  it("Ink-stripped Shift+Enter CSI `[27;2;13~` is a newline, not draft text", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("omega-shift-a");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-shift-a"));
    stdin.write("[27;2;13~");
    stdin.write("omega-shift-b");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-shift-b"));
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("[27;2;13~");
    expect(submitted).toEqual([]);
  });

  it("Option/Alt+Enter as one chunk ESC CR is a newline, not a submit", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("omega-alt-a");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-alt-a"));
    stdin.write("\x1b\r");
    stdin.write("omega-alt-b");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-alt-b"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("omega-alt-a");
    expect(frame).toContain("omega-alt-b");
    expect(submitted).toEqual([]);
  });

  it("Option/Alt+Enter as split ESC then CR is a newline, not a submit", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("omega-alt-a");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-alt-a"));
    stdin.write("\x1b");
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    stdin.write("\r");
    stdin.write("omega-alt-b");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-alt-b"));
    expect(submitted).toEqual([]);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("omega-alt-a");
    expect(frame).toContain("omega-alt-b");
  });

  it("kitty CSI-u Shift+Enter is a newline even when Ink reports it as printable Return", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("omega-shift-a");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-shift-a"));
    stdin.write("\x1b[13;2u");
    stdin.write("omega-shift-b");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("omega-shift-b"));
    expect(submitted).toEqual([]);
    expect(lastFrame() ?? "").not.toContain("[13;2u");
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["omega-shift-a\nomega-shift-b"]));
  });

  it("kitty CSI-u Shift+Enter press + release inserts ONE newline (never doubles on key-up)", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("line1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("line1"));
    stdin.write("\x1b[13;2:1u");
    stdin.write("\x1b[13;2:3u");
    stdin.write("line2");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("line2"));
    expect(submitted).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["line1\nline2"]));
  });

  it("kitty CSI-u Shift+Enter with CapsLock/NumLock modifier bits inserts a newline, while CapsLock+Enter still submits", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("caps");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("caps"));
    stdin.write("\x1b[13;66u"); // Shift + CapsLock
    stdin.write("num");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("num"));
    stdin.write("\x1b[13;130u"); // Shift + NumLock
    stdin.write("done");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("done"));
    expect(submitted).toEqual([]);
    stdin.write("\x1b[13;65u"); // plain Enter + CapsLock only -> submit
    await vi.waitFor(() => expect(submitted).toEqual(["caps\nnum\ndone"]));
  });

  it("bare LF (legacy Ctrl+J / Terminal.app Shift+Enter) and Kitty Ctrl+J both insert a newline", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("one");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("one"));
    stdin.write("\n"); // legacy Ctrl+J / LF
    stdin.write("two");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("two"));
    stdin.write("\x1b[106;5u"); // Kitty CSI-u Ctrl+J
    stdin.write("three");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("three"));
    expect(submitted).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["one\ntwo\nthree"]));
  });

  it("Kitty Super/Cmd chords do not leak characters into the composer, and Kitty Ctrl+Shift+Z/Ctrl+_ undo/redo works", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("hi");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hi"));
    stdin.write("\x1b[107;9u"); // Super+k (Cmd+K)
    stdin.write("!");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hi!"));
    expect(lastFrame() ?? "").not.toContain("hik");
    stdin.write("\x1b[122;6u"); // Kitty Ctrl+Shift+Z undo
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("hi!"));
    stdin.write("\x1b[95;5u"); // Kitty Ctrl+_ redo
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hi!"));
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["hi!"]));
  });

  it("Shift+Enter inserts a newline even while the slash menu is open (does not run the command)", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(
      <Harness
        onSubmit={(v) => submitted.push(v)}
        commands={["/help", "/status"]}
        commandEntries={[
          { name: "/help", summary: "show commands" },
          { name: "/status", summary: "show status" },
        ]}
      />
    );
    stdin.write("/he");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/help"));
    stdin.write("\x1b[13;2u");
    stdin.write("next line");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("next line"));
    expect(submitted).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["/he\nnext line"]));
  });
});

describe("Composer key semantics (pure reducer — deterministic)", () => {
  it("typing characters builds the value", () => {
    let s = { value: "", historyIndex: 0 };
    for (const ch of ["g", "o"]) {
      s = applyComposerKey(s, ch, noKeys, []);
    }
    expect(s.value).toBe("go");
  });

  it("Return submits (signals submit, not newline) when not shift and no trailing backslash", () => {
    const r = applyComposerKey({ value: "go", historyIndex: 0 }, "", k({ return: true }), []);
    expect(r.submit).toBe("go");
  });

  it("Shift+Return inserts a newline instead of submitting", () => {
    const r = applyComposerKey({ value: "go", historyIndex: 0 }, "", k({ return: true, shift: true }), []);
    expect(r.value).toBe("go\n");
    expect(r.submit).toBeUndefined();
  });
});

describe("Composer slash Tab completion (pure reducer)", () => {
  const CMDS = ["/review", "/resume", "/run", "/help"];
  it("Tab completes a unique slash prefix", () => {
    const r = applyComposerKey({ value: "/he", historyIndex: 0 }, "", k({ tab: true }), [], CMDS);
    expect(r.value).toBe("/help ");
  });
  it("Tab on an ambiguous prefix advances to the common prefix", () => {
    const r = applyComposerKey({ value: "/r", historyIndex: 0 }, "", k({ tab: true }), [], CMDS);
    expect(r.value).toBe("/r"); // /review,/resume,/run → lcp "/r"
  });
  it("Tab on plain text does nothing", () => {
    const r = applyComposerKey({ value: "hello", historyIndex: 0 }, "", k({ tab: true }), [], CMDS);
    expect(r.value).toBe("hello");
  });
});

describe("applyComposerKey — cursor & line editing (I8)", () => {
  it("← / → move the cursor within the value (clamped)", () => {
    expect(applyComposerKey({ value: "abc", historyIndex: 0, cursor: 2 }, "", k({ leftArrow: true }), []).cursor).toBe(1);
    expect(applyComposerKey({ value: "abc", historyIndex: 0, cursor: 0 }, "", k({ leftArrow: true }), []).cursor).toBe(0);
    expect(applyComposerKey({ value: "abc", historyIndex: 0, cursor: 1 }, "", k({ rightArrow: true }), []).cursor).toBe(2);
    expect(applyComposerKey({ value: "abc", historyIndex: 0, cursor: 3 }, "", k({ rightArrow: true }), []).cursor).toBe(3);
  });

  it("← and → cross a newline in a multiline draft, with reordering off and on", () => {
    for (const value of [undefined, "on"]) {
      vi.stubEnv("OMEGA_TUI_BIDI", value);
      expect(applyComposerKey({ value: "ab\ncd", historyIndex: 0, cursor: 2 }, "", k({ rightArrow: true }), []).cursor).toBe(3);
      expect(applyComposerKey({ value: "ab\ncd", historyIndex: 0, cursor: 3 }, "", k({ leftArrow: true }), []).cursor).toBe(2);
    }
    vi.unstubAllEnvs();
  });

  it("moves across mixed RTL text by visual order", () => {
    vi.stubEnv("OMEGA_TUI_BIDI", "on");
    expect(applyComposerKey({ value: "ab שלום cd", historyIndex: 0, cursor: 3 }, "", k({ rightArrow: true }), []).cursor).toBe(8);
    expect(applyComposerKey({ value: "ab שלום cd", historyIndex: 0, cursor: 8 }, "", k({ leftArrow: true }), []).cursor).toBe(7);
    vi.unstubAllEnvs();
  });

  it("typing inserts at the cursor (not the end)", () => {
    const r = applyComposerKey({ value: "ac", historyIndex: 0, cursor: 1 }, "b", noKeys, []);
    expect(r.value).toBe("abc");
    expect(r.cursor).toBe(2);
  });

  it("backspace deletes the char BEFORE the cursor", () => {
    const r = applyComposerKey({ value: "abc", historyIndex: 0, cursor: 2 }, "", k({ backspace: true }), []);
    expect(r.value).toBe("ac");
    expect(r.cursor).toBe(1);
  });

  it("Ctrl-A / Ctrl-E jump to line start / end (current line in multiline)", () => {
    expect(applyComposerKey({ value: "one\ntwo", historyIndex: 0, cursor: 6 }, "a", k({ ctrl: true }), []).cursor).toBe(4); // start of "two"
    expect(applyComposerKey({ value: "one\ntwo", historyIndex: 0, cursor: 4 }, "e", k({ ctrl: true }), []).cursor).toBe(7); // end of "two"
  });

  it("Home / End jump to line start / end, like Ctrl-A / Ctrl-E; with Ctrl they reach the whole draft's ends", () => {
    expect(applyComposerKey({ value: "one\ntwo", historyIndex: 0, cursor: 6 }, "", k({ home: true }), []).cursor).toBe(4);
    expect(applyComposerKey({ value: "one\ntwo", historyIndex: 0, cursor: 4 }, "", k({ end: true }), []).cursor).toBe(7);
    expect(applyComposerKey({ value: "one\ntwo", historyIndex: 0, cursor: 1 }, "", k({ end: true }), []).cursor).toBe(3);
    // Ctrl+Home arrives with an EMPTY input and ctrl set — it used to fall into the ⌃U branch and delete.
    const ctrlHome = applyComposerKey({ value: "one\ntwo", historyIndex: 0, cursor: 6 }, "", k({ home: true, ctrl: true }), []);
    expect(ctrlHome).toMatchObject({ value: "one\ntwo", cursor: 0 });
    expect(applyComposerKey({ value: "one\ntwo", historyIndex: 0, cursor: 1 }, "", k({ end: true, ctrl: true }), []).cursor).toBe(7);
  });

  it("Ctrl-W deletes the word before the cursor", () => {
    const r = applyComposerKey({ value: "foo bar baz", historyIndex: 0, cursor: 7 }, "w", k({ ctrl: true }), []);
    expect(r.value).toBe("foo  baz");
    expect(r.cursor).toBe(4);
  });

  it("Ctrl-K deletes from the cursor to end of line", () => {
    const r = applyComposerKey({ value: "hello world", historyIndex: 0, cursor: 5 }, "k", k({ ctrl: true }), []);
    expect(r.value).toBe("hello");
    expect(r.cursor).toBe(5);
  });

  it("Ctrl-U deletes from line start to the cursor (clears when at end)", () => {
    expect(applyComposerKey({ value: "hello", historyIndex: 0, cursor: 5 }, "u", k({ ctrl: true }), []).value).toBe("");
    const partial = applyComposerKey({ value: "hello", historyIndex: 0, cursor: 3 }, "u", k({ ctrl: true }), []);
    expect(partial.value).toBe("lo");
    expect(partial.cursor).toBe(0);
  });

  it("Shift+Enter inserts a newline at the cursor", () => {
    const r = applyComposerKey({ value: "ab", historyIndex: 0, cursor: 1 }, "", k({ return: true, shift: true }), []);
    expect(r.value).toBe("a\nb");
    expect(r.cursor).toBe(2);
  });

  it("omitted cursor defaults to end-of-value (back-compat: append + delete-last)", () => {
    expect(applyComposerKey({ value: "ab", historyIndex: 0 }, "c", noKeys, []).value).toBe("abc");
    expect(applyComposerKey({ value: "abc", historyIndex: 0 }, "", k({ backspace: true }), []).value).toBe("ab");
  });
});

/** Controlled wrapper carrying a `history` prop — mirrors exactly how App wires Composer (I2). */
function HistoryHarness(props: { history: readonly string[] }) {
  const [value, setValue] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={() => {}}
      history={props.history}
      placeholder="type here"
    />
  );
}

describe("Composer history recall (rendered - proves the App-to-Composer history wiring, I2)", () => {
  const ESC = String.fromCharCode(27);
  const UP = `${ESC}[A`;
  const DOWN = `${ESC}[B`;

  it("↑ recalls the most-recent submitted entry into the visible value", async () => {
    const { stdin, lastFrame } = render(<HistoryHarness history={["first prompt", "second prompt"]} />);
    stdin.write(UP);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second prompt"));
  });

  it("↑↑ walks to older entries, ↓ walks back toward newer", async () => {
    const { stdin, lastFrame } = render(<HistoryHarness history={["alpha", "beta"]} />);
    // Await a re-render between keystrokes: each Up reads the committed historyIndex; two writes in one
    // microtask would both see the stale index (real keypresses never arrive in the same tick).
    stdin.write(UP); // beta (newest)
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("beta"));
    stdin.write(UP); // alpha (older)
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("alpha"));
    stdin.write(DOWN); // back to beta
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("beta"));
  });

  it("FIX.2 — ↑ past a `/command` entry keeps walking history (the slash menu must NOT trap ↑/↓)", async () => {
    const { stdin, lastFrame } = render(<HistoryHarness history={["older prompt", "/society-mode"]} />);
    stdin.write(UP); // recalls "/society-mode" (newest) — must NOT open+trap the slash menu
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/society-mode"));
    stdin.write(UP); // ↑ again must continue history to the older entry, not navigate a slash menu
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("older prompt"));
  });
});

/** Controlled wrapper carrying the mention props — mirrors how App wires Composer for `@` paths and skills. */
function MentionHarness(props: { listPathEntries?: ChatCompletionListPathEntries; skillMentionNames?: readonly string[] }) {
  const [value, setValue] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={() => {}}
      {...(props.listPathEntries !== undefined ? { listPathEntries: props.listPathEntries } : {})}
      {...(props.skillMentionNames !== undefined ? { skillMentionNames: props.skillMentionNames } : {})}
      placeholder="type here"
    />
  );
}

describe("Composer @-mention completion (rendered — I4)", () => {
  const ESC = String.fromCharCode(27);
  const LEFT = `${ESC}[D`;
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
  const list: ChatCompletionListPathEntries = async (dir) =>
    dir === "."
      ? [
          { name: "app.ts", kind: "file" },
          { name: "agent.ts", kind: "file" },
          { name: "src", kind: "directory" }
        ]
      : [];

  it("typing @<prefix> offers a loaded skill alongside workspace paths", async () => {
    const { stdin, lastFrame } = render(<MentionHarness listPathEntries={list} skillMentionNames={["repo-scanner"]} />);
    stdin.write("@rep");
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("@repo-scanner");
    });
  });

  it("typing @<prefix> opens a dropdown of matching workspace paths", async () => {
    const { stdin, lastFrame } = render(<MentionHarness listPathEntries={list} />);
    stdin.write("@a");
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("@app.ts");
      expect(f).toContain("@agent.ts");
      expect(f).not.toContain("@src"); // "src" does not start with the typed base "a"
    });
  });

  it("a list that lands late shows the word at the cursor by then, and Enter or Tab typed blind choose nothing from it", async () => {
    let land!: () => void;
    const late: ChatCompletionListPathEntries = (dir) => new Promise((resolve) => { land = () => { void list(dir).then(resolve); }; });
    const drafts: string[] = [];
    const sent: string[] = [];
    function LateHarness() {
      const [value, setValue] = useState("");
      return <Composer theme={defaultTuiTheme} value={value} onChange={(next) => { drafts.push(next); setValue(next); }} onSubmit={(text) => { sent.push(text); }} listPathEntries={late} placeholder="type here" />;
    }
    const { stdin, lastFrame } = render(<LateHarness />);
    stdin.write("@");
    await vi.waitFor(() => expect(land).toBeDefined());
    stdin.write("ag");
    await new Promise((resolve) => setTimeout(resolve, MENTION_LIST_TYPE_AHEAD_MS + 20));
    land();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@agent.ts"));
    expect(lastFrame() ?? "").not.toContain("@app.ts");
    stdin.write("\t");
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["@ag"]));
    expect(drafts.join("\n")).not.toContain("@agent.ts");
  });

  it("a list that landed late can be chosen from once it has been on screen", async () => {
    const late: ChatCompletionListPathEntries = async (dir) => { await new Promise((resolve) => setTimeout(resolve, MENTION_LIST_TYPE_AHEAD_MS + 20)); return list(dir); };
    const { stdin, lastFrame } = render(<MentionHarness listPathEntries={late} />);
    stdin.write("@a");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@agent.ts"), { timeout: 3_000 });
    await new Promise((resolve) => setTimeout(resolve, MENTION_LIST_TYPE_AHEAD_MS + 20));
    stdin.write("\t");
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("@agent.ts");
      expect(f).not.toContain("@app.ts");
    });
  });

  it("finds a file by its name in a folder with more files than one answer holds", async () => {
    const names = Array.from({ length: 3_000 }, (_, i) => `file-${String(i).padStart(4, "0")}.txt`);
    const asked: (string | undefined)[] = [];
    const long: ChatCompletionListPathEntries = async (_dir, prefix) => {
      asked.push(prefix);
      return names.filter((name) => name.startsWith(prefix ?? "")).slice(0, MENTION_LIST_PAGE).map((name) => ({ name, kind: "file" as const }));
    };
    const { stdin, lastFrame } = render(<MentionHarness listPathEntries={long} />);
    stdin.write("@");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@file-0000.txt"));
    expect(asked).toEqual([undefined]);
    for (const key of "file-9") stdin.write(key);
    await flush();
    expect(lastFrame() ?? "").not.toContain(".txt"); // no name starts with that
    for (const key of ["\u007f", ..."2777"]) stdin.write(key);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@file-2777.txt"));
    expect(lastFrame() ?? "").not.toContain("@file-0000.txt");
    stdin.write("\t");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@file-2777.txt "));
  });

  it("Enter typed before a slow answer for the name chooses nothing from it", async () => {
    const page = Array.from({ length: MENTION_LIST_PAGE }, (_, i) => ({ name: `a${i}.txt`, kind: "file" as const }));
    const slow: ChatCompletionListPathEntries = async (_dir, prefix) => {
      if (prefix === undefined) return page;
      await new Promise((resolve) => setTimeout(resolve, MENTION_LIST_TYPE_AHEAD_MS + 20));
      return [{ name: "zebra.txt", kind: "file" }];
    };
    const drafts: string[] = [];
    function SlowHarness() {
      const [value, setValue] = useState("");
      return <Composer theme={defaultTuiTheme} value={value} onChange={(next) => { drafts.push(next); setValue(next); }} onSubmit={() => {}} listPathEntries={slow} placeholder="type here" />;
    }
    const { stdin, lastFrame } = render(<SlowHarness />);
    stdin.write("@");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@a0.txt"));
    stdin.write("z");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@zebra.txt"), { timeout: 3_000 });
    stdin.write("\t");
    await flush();
    expect(drafts.at(-1)).toBe("@z");
    await new Promise((resolve) => setTimeout(resolve, MENTION_LIST_TYPE_AHEAD_MS + 20));
    stdin.write("\t");
    await vi.waitFor(() => expect(drafts.at(-1)).toBe("@zebra.txt "));
  });

  it("asks a folder that fits in one answer only once", async () => {
    let asked = 0;
    const counted: ChatCompletionListPathEntries = (dir) => { asked += 1; return list(dir); };
    const { stdin, lastFrame } = render(<MentionHarness listPathEntries={counted} />);
    for (const key of "@ag") stdin.write(key);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@agent.ts"));
    await flush();
    expect(asked).toBe(1);
  });

  it("Tab inserts the highlighted candidate (file → trailing space, menu closes)", async () => {
    const { stdin, lastFrame } = render(<MentionHarness listPathEntries={list} />);
    stdin.write("@a");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@agent.ts")); // sorted: agent.ts first
    stdin.write("\t");
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("@agent.ts");
      expect(f).not.toContain("@app.ts"); // menu closed after the pick
    });
  });

  it("detects the @-mention at the CURSOR mid-line, not just at end (the I8 cursor seam)", async () => {
    // Type "x", move the cursor before it, then insert "@a". With cursor-aware detection the active token is
    // "@a" (base "a" → app/agent match). An end-anchored detector would see "@ax" (base "ax" → no matches),
    // so this dropdown opening can ONLY happen if detection uses value.slice(0, cursor).
    const { stdin, lastFrame } = render(<MentionHarness listPathEntries={list} />);
    stdin.write("x");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("x"));
    stdin.write(LEFT); // cursor before "x"
    await flush();     // let the cursor move commit before inserting (avoids the stale-state batch)
    stdin.write("@a");
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("@app.ts");
      expect(f).toContain("@agent.ts");
    });
  });

  it("keeps @-mention completion ahead of passive slash argument help inside a command", async () => {
    const { lastFrame } = render(
      <Composer
        theme={defaultTuiTheme}
        value="/review @a"
        onChange={() => {}}
        onSubmit={() => {}}
        listPathEntries={list}
        commandEntries={[
          {
            name: "/review",
            summary: "code-review a diff",
            usage: "/review [scope]",
            effectLabel: "asks the AI",
            safetyLabel: "Starts a model turn"
          }
        ]}
      />
    );
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toContain("@app.ts");
      expect(f).toContain("@agent.ts");
      expect(f).not.toContain("args");
    });
  });
});

describe("Composer — keys that arrive in one read, before the list for them is drawn", () => {
  const DOWN = "\x1b[B";
  function BurstHarness(props: {
    readonly drafts: string[];
    readonly onSubmit: (text: string) => void;
    readonly listPathEntries?: ChatCompletionListPathEntries;
    readonly history?: readonly string[];
    readonly commandEntries?: readonly SlashMenuEntry[];
    readonly skillMentionNames?: readonly string[];
    readonly onEscapeConsumed?: () => void;
    readonly answeringQuestion?: boolean;
    readonly vimEnabled?: boolean;
  }) {
    const [value, setValue] = useState("");
    const { drafts, ...rest } = props;
    return (
      <Composer
        theme={defaultTuiTheme}
        value={value}
        onChange={(next) => { drafts.push(next); setValue(next); }}
        {...rest}
      />
    );
  }
  afterEach(() => vi.restoreAllMocks());
  /** The terminal says that it marks pastes, so every Enter is typed. */
  const marksPastes = () => vi.spyOn(pasteMarkers, "known").mockReturnValue(true);
  const mount = (props: Partial<Parameters<typeof BurstHarness>[0]> = {}) => {
    const drafts: string[] = [];
    const onSubmit = vi.fn<(text: string) => void>();
    const view = render(<BurstHarness drafts={drafts} onSubmit={onSubmit} {...props} />);
    return { ...view, drafts, onSubmit, draft: () => drafts.at(-1) };
  };
  const files: ChatCompletionListPathEntries = async (dir) =>
    dir === "."
      ? [
          { name: "agent.ts", kind: "file" },
          { name: "app.ts", kind: "file" },
          { name: "notes.md", kind: "file" },
          { name: "src", kind: "directory" }
        ]
      : [];
  const entry = (name: string): SlashMenuEntry => ({ name, summary: `runs ${name}`, usage: name, effectLabel: "local", safetyLabel: "Safe" });

  it.each([
    ["text and Enter", "no\r", "@notes.md "],
    ["text, an arrow and Enter", `a${DOWN}\r`, "@app.ts "],
    ["a corrected typo and Enter", "x\x7fno\r", "@notes.md "],
  ])("the file list: %s insert the file they select", async (_name, keys, draft) => {
    const view = mount({ listPathEntries: files });
    view.stdin.write("@");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("@agent.ts"));
    view.stdin.write(keys);
    await vi.waitFor(() => expect(view.draft()).toBe(draft));
    expect(view.onSubmit).not.toHaveBeenCalled();
  });

  it("the file list: a name that matches nothing never inserts the file of the older list", async () => {
    const view = mount({ listPathEntries: files });
    view.stdin.write("@");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("@agent.ts"));
    view.stdin.write("zzz\r");
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledWith("@zzz"));
  });

  it("the file list: entries of one directory are never offered as files of another", async () => {
    const view = mount({ listPathEntries: files });
    view.stdin.write("@");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("@agent.ts"));
    view.stdin.write("src/a");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").not.toContain("@agent.ts"));
    view.stdin.write("\r"); // src/ has nothing: the text is sent as it is
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledWith("@src/a"));
    expect(view.drafts.join("\n")).not.toContain("src/agent.ts");
  });

  /** Folders that are read only when the test says so. */
  const heldFiles = () => {
    const answers = new Map<string, { list: (entries: readonly ChatCompletionPathEntry[]) => void; fail: () => void }>();
    const listPathEntries: ChatCompletionListPathEntries = (dir) =>
      dir === "."
        ? files(dir)
        : new Promise((resolve, reject) => {
            answers.set(dir, { list: resolve, fail: () => reject(new Error("EACCES")) });
          });
    const src = async () => {
      await vi.waitFor(() => expect(answers.has("src")).toBe(true));
      return answers.get("src")!;
    };
    return { listPathEntries, src };
  };
  const SRC: readonly ChatCompletionPathEntry[] = [
    { name: "main.ts", kind: "file" },
    { name: "map.ts", kind: "file" },
  ];
  const openFileList = async (listPathEntries: ChatCompletionListPathEntries) => {
    const view = mount({ listPathEntries, history: ["an older message"] });
    view.stdin.write("see @");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("@agent.ts"));
    return view;
  };

  it.each([
    ["text and Enter", ["src/ma\r"], "see @src/ma"],
    ["text, an arrow and Enter", [`src/ma${DOWN}\r`], "see @src/ma"],
    ["an arrow, text and Enter", [`${DOWN}src/ma\r`], "see @src/ma"],
    ["a corrected typo and Enter", ["src/maq\x7f\r"], "see @src/ma"],
    ["two corrected letters, an arrow and Enter", [`src/mzz\x7f\x7fa${DOWN}\r`], "see @src/ma"],
    ["several Enters", ["src/ma\r", "\r", "\r"], "see @src/ma"],
    ["a paste and Enter", ["\x1b[200~src/ma\x1b[201~", "\r"], "see @src/ma"],
    ["text, an arrow up and Enter", [`src/ma\x1b[A\r`], "see @src/ma"],
  ])("the file list: %s for a folder that is not read yet wait for it; the next Enter picks", async (_name, writes, draft) => {
    if (_name === "several Enters") marksPastes();
    const { listPathEntries, src } = heldFiles();
    const view = await openFileList(listPathEntries);
    for (const keys of writes) view.stdin.write(keys);
    const folder = await src();
    expect(view.draft()).toBe(draft);
    folder.list(SRC);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("enter picks from the list"));
    expect(view.lastFrame() ?? "").toContain("@src/map.ts");
    expect(view.draft()).toBe(draft);
    expect(view.onSubmit).not.toHaveBeenCalled();
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.draft()).toBe("see @src/main.ts "));
    expect(view.onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ["text and Enter", "@ag\r", "see @ag"],
    ["an arrow and Enter", `@${DOWN}\r`, "see @"],
  ])("the file list: %s typed together with the @ keep the draft", async (_name, keys, draft) => {
    const view = mount({ listPathEntries: files, history: ["an older message"] });
    view.stdin.write("see ");
    await vi.waitFor(() => expect(view.draft()).toBe("see "));
    view.stdin.write(keys);
    expect(view.draft()).toBe(draft);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("enter picks from the list"));
    expect(view.onSubmit).not.toHaveBeenCalled();
    expect(view.draft()).toBe(draft);
  });

  /** Every folder is read only when the test says so. */
  const heldFolder = () => {
    let settle: { readonly list: (entries: readonly ChatCompletionPathEntry[]) => void; readonly fail: () => void } | undefined;
    const listPathEntries: ChatCompletionListPathEntries = () =>
      new Promise((resolve, reject) => {
        settle = { list: resolve, fail: () => reject(new Error("ENOENT")) };
      });
    const asked = async () => {
      await vi.waitFor(() => expect(settle).toBeDefined());
      return settle!;
    };
    return { listPathEntries, asked };
  };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it.each([
    ["a whole file name", ["see @src/main.ts\r"], "see @src/main.ts", SRC],
    ["a file name that others start with", ["see @src/main.ts\r"], "see @src/main.ts", [...SRC, { name: "main.tsx", kind: "file" }]],
    ["lines of a file", ["see @src/main.ts:3-9\r"], "see @src/main.ts:3-9", SRC],
    ["a folder", ["look in @src\r"], "look in @src", [{ name: "src", kind: "directory" }]],
    ["a folder with its slash", ["look in @src/\r"], "look in @src/", SRC],
    ["a name that is no file", ["ask @bob\r"], "ask @bob", [{ name: "src", kind: "directory" }]],
    ["an arrow in an empty list", [`ask @bob${DOWN}\r`], "ask @bob", []],
    ["two Enters", ["ask @bob\r", "\r"], "ask @bob", []],
    ["an Enter of its own", ["ask @bob", "\r"], "ask @bob", []],
    ["a paste and Enter", ["\x1b[200~ask @bob\x1b[201~", "\r"], "ask @bob", []],
    ["the argument of a command", ["/alpha @src/main.ts\r"], "/alpha @src/main.ts", SRC],
  ] as const)("the file list: Enter sends %s by itself, once the folder is read, and once", async (_name, writes, sent, entries) => {
    if (_name === "two Enters") marksPastes();
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries, commandEntries: [entry("/alpha")] });
    for (const keys of writes) view.stdin.write(keys);
    const folder = await asked();
    expect(view.onSubmit).not.toHaveBeenCalled();
    folder.list(entries);
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledWith(sent));
    expect(view.draft()).toBe("");
    await pause(30);
    expect(view.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("the file list: an arrow between a whole name and its Enter keeps the message, to pick from the list", async () => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write(`see @src/main.ts${DOWN}\r`);
    (await asked()).list([...SRC, { name: "main.tsx", kind: "file" }]);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("enter picks from the list"));
    expect(view.onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ["an arrow behind the Enter", [`see @src/main.ts\r${DOWN}`]],
    ["an arrow on a draft that was cleared and typed again", [`see @src/main.ts${DOWN}`, "\x15", "see @src/main.ts\r"]],
  ])("the file list: %s does not keep a whole name", async (_name, writes) => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    for (const keys of writes) view.stdin.write(keys);
    (await asked()).list([...SRC, { name: "main.tsx", kind: "file" }]);
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledWith("see @src/main.ts"));
  });

  it("the file list: a draft that the chat put in the place of the first one is not sent by its Enter", async () => {
    const { listPathEntries, asked } = heldFolder();
    const onSubmit = vi.fn();
    const ui = (value: string) => (
      <Composer theme={defaultTuiTheme} value={value} onChange={() => {}} onSubmit={onSubmit} listPathEntries={listPathEntries} />
    );
    const view = render(ui("ask @bob"));
    const folder = await asked();
    view.stdin.write("\r");
    view.rerender(ui("ask @tom"));
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("@tom"));
    folder.list([]);
    await pause(30);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("the file list: Enter sends a package name whose folder does not exist by itself", async () => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("npm i @types/node\r");
    (await asked()).fail();
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledWith("npm i @types/node"));
  });

  it("the file list: Enter sends the text as typed when the folder does not answer, and only once", async () => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("see @src/ma\r");
    const folder = await asked();
    const from = Date.now();
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledWith("see @src/ma"), { timeout: 15_000 });
    expect(Date.now() - from).toBeGreaterThan(500);
    folder.list(SRC);
    await pause(30);
    expect(view.onSubmit).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("the file list: text behind the Enter is the next message, and the first one goes out as typed", async () => {
    marksPastes(); // elsewhere such text may be the next line of a paste
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("ask @bob\r");
    await asked();
    view.stdin.write("and then this");
    expect(view.onSubmit.mock.calls).toEqual([["ask @bob"]]);
    expect(view.draft()).toBe("and then this");
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.onSubmit.mock.calls.map(([text]) => text as string)).toEqual(["ask @bob", "and then this"]));
  });

  it("the file list: Ctrl-R behind the Enter searches the history, and the message is sent first", async () => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries, history: ["first one", "second one"] });
    view.stdin.write("see @src/main.ts\r");
    const folder = await asked();
    view.stdin.write("\x12");
    expect(view.onSubmit.mock.calls).toEqual([["see @src/main.ts"]]);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("(reverse-i-search)"));
    folder.list(SRC);
    view.stdin.write("fir\r");
    await vi.waitFor(() => expect(view.draft()).toBe("first one"));
    expect(view.onSubmit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Tab", "\t", ""],
    ["Ctrl-P", "\x10", ""],
    ["Ctrl-U", "\x15", ""],
    ["Shift+Enter", "\x1b[13;2u", "\n"],
    ["a paste", "\x1b[200~more\x1b[201~", "more"],
  ])("the file list: %s behind the Enter comes after the message", async (_name, key, draft) => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("ask @bob\r");
    const folder = await asked();
    view.stdin.write(key);
    folder.list([]);
    await pause(30);
    expect(view.onSubmit.mock.calls).toEqual([["ask @bob"]]);
    expect(view.draft()).toBe(draft);
  });

  it.each([
    ["Backspace", "\x7f", "ask @bo"],
    ["Esc", "\x1b", "ask @bob"],
    ["Ctrl-C", "\x03", "ask @bob"],
    ["an arrow to the left", "\x1b[D", "ask @bob"],
  ])("the file list: %s behind the Enter takes it back", async (_name, key, draft) => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("ask @bob\r");
    const folder = await asked();
    view.stdin.write(key);
    await pause(30);
    folder.list([]);
    await pause(30);
    expect(view.onSubmit).not.toHaveBeenCalled();
    expect(view.draft()).toBe(draft);
  });

  it.each([
    ["is typed", true],
    ["comes with the text", false],
  ])("the file list: an Enter that %s does not answer a question that opens before the folder is read", async (_name, marks) => {
    if (marks) marksPastes();
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("ask @bob\r");
    const folder = await asked();
    view.rerender(<BurstHarness drafts={view.drafts} onSubmit={view.onSubmit} listPathEntries={listPathEntries} answeringQuestion />);
    folder.list([]);
    await pause(200);
    expect(view.onSubmit).not.toHaveBeenCalled();
    expect(view.draft()).toBe("ask @bob");
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.onSubmit.mock.calls).toEqual([["ask @bob"]]));
  });

  it("the file list: in vim mode an Esc behind the Enter ends INSERT, and the message is sent", async () => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries, vimEnabled: true });
    view.stdin.write("ask @bob\r");
    const folder = await asked();
    view.stdin.write("\x1b");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("NORMAL"));
    folder.list([]);
    await pause(30);
    expect(view.onSubmit.mock.calls).toEqual([["ask @bob"]]);
    expect(view.draft()).toBe("");
  });

  it("the file list: a second Enter right after a late list does not send the unfinished name", async () => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("see @src/ma");
    const folder = await asked();
    await vi.waitFor(() => expect(view.draft()).toBe("see @src/ma"));
    view.stdin.write("\r");
    await pause(MENTION_LIST_TYPE_AHEAD_MS + 20);
    folder.list(SRC);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("enter picks from the list"));
    view.stdin.write("\r");
    view.stdin.write("\r");
    await pause(30);
    expect(view.onSubmit).not.toHaveBeenCalled();
    expect(view.draft()).toBe("see @src/ma");
    expect(view.lastFrame() ?? "").toContain("enter picks from the list");
    await pause(MENTION_LIST_TYPE_AHEAD_MS);
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.draft()).toBe("see @src/main.ts "));
    expect(view.onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ["Alt+Enter", "\x1b\r"],
    ["Shift+Enter", "\x1b[13;2u"],
    ["Ctrl-J", "\n"],
  ])("the file list: %s right after a late list starts a new line", async (_name, key) => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("see @src/ma");
    const folder = await asked();
    await vi.waitFor(() => expect(view.draft()).toBe("see @src/ma"));
    view.stdin.write("\r");
    await pause(MENTION_LIST_TYPE_AHEAD_MS + 20);
    folder.list(SRC);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("enter picks from the list"));
    view.stdin.write(key);
    await vi.waitFor(() => expect(view.draft()).toBe("see @src/ma\n"));
    view.stdin.write("x");
    await vi.waitFor(() => expect(view.draft()).toBe("see @src/ma\nx"));
    expect(view.onSubmit).not.toHaveBeenCalled();
  });

  it("the file list: Esc and then Enter right after a late list send the unfinished name as typed", async () => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("see @src/ma");
    const folder = await asked();
    await vi.waitFor(() => expect(view.draft()).toBe("see @src/ma"));
    view.stdin.write("\r");
    await pause(MENTION_LIST_TYPE_AHEAD_MS + 20);
    folder.list(SRC);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("enter picks from the list"));
    view.stdin.write("\x1b");
    await pause(60); // closer together they are Alt+Enter
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.onSubmit.mock.calls).toEqual([["see @src/ma"]]));
  });

  it("the file list: a skill whose name matches is not taken for the file that is still being read", async () => {
    const { listPathEntries, asked } = heldFolder();
    const view = mount({ listPathEntries, skillMentionNames: ["reader"] });
    view.stdin.write("see @read\r");
    const folder = await asked();
    expect(view.draft()).toBe("see @read");
    folder.list([{ name: "readme.md", kind: "file" }]);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("enter picks from the list"));
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.draft()).toBe("see @readme.md "));
    expect(view.onSubmit).not.toHaveBeenCalled();
  });

  it("the file list: Tab for a folder that is not read yet says so", async () => {
    const { listPathEntries } = heldFolder();
    const view = mount({ listPathEntries });
    view.stdin.write("see @src/ma");
    view.stdin.write("\t");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("press tab again"));
    expect(view.draft()).toBe("see @src/ma");
  });

  it("the file list: Esc and a line break still work while the folder is being read", async () => {
    const { listPathEntries, src } = heldFiles();
    const onEscapeConsumed = vi.fn();
    const view = mount({ listPathEntries, onEscapeConsumed });
    view.stdin.write("see @src/ma");
    await src();
    view.stdin.write("\n");
    await vi.waitFor(() => expect(view.draft()).toBe("see @src/ma\n"));
    view.stdin.write("\x7f");
    await vi.waitFor(() => expect(view.draft()).toBe("see @src/ma"));
    view.stdin.write("\x1b");
    await vi.waitFor(() => expect(onEscapeConsumed).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 400)); // Esc and Enter close together are Alt+Enter
    view.stdin.write("\r"); // the list was dismissed, so the text is what the user wants to send
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledWith("see @src/ma"));
  });

  it.each([
    ["Enter after it", "fixx\x7f the test\r", "fix the test"],
    ["several in a row", "fix ab\x7f\x7fthe test\r", "fix the test"],
    ["right before Enter", "fix the testt\x7f\r", "fix the test"],
  ])("Backspace inside typed text erases: %s", async (_name, keys, sent) => {
    const view = mount();
    view.stdin.write(keys);
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledTimes(1));
    expect(view.onSubmit).toHaveBeenCalledWith(sent);
  });

  it.each([
    ["Backspaces behind a long word", `abcdefghijklmnopqrstuvwxyz${"\x7f".repeat(20)}`, "abcdef"],
    ["Backspace behind emoji, flags and wide letters", "a👍🏽👩‍👩‍👧\x7f🇮🇳🇮🇳\x7f你好吗\x7f\x7f们", "a👍🏽🇮🇳你们"],
    ["Ctrl-W", "one two three\x17four", "one two four"],
    ["Ctrl-W twice", "one two three\x17\x17four", "one four"],
    ["Ctrl-U", "wrong line\x15right", "right"],
    ["Ctrl-U and Ctrl-Y", "wrong\x15not \x19", "not wrong"],
    ["Ctrl-A and Ctrl-E", "bcd\x01a\x05e", "abcde"],
    ["Left and Ctrl-K", "abcdef\x1b[D\x1b[D\x1b[D\x0bZ", "abcZ"],
    ["Left and Right", "abcd\x1b[D\x1b[DX\x1b[CY", "abXcYd"],
    ["Home and End", "bcd\x1b[Ha\x1b[Fe", "abcde"],
  ])("keys of one read act one after the other: %s", async (_name, keys, draft) => {
    const view = mount();
    view.stdin.write(keys);
    await vi.waitFor(() => expect(view.draft()).toBe(draft));
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledWith(draft));
  });

  it("two Ctrl-W in one read cut two words", async () => {
    const view = mount();
    view.stdin.write("one two three");
    await vi.waitFor(() => expect(view.draft()).toBe("one two three"));
    view.stdin.write("\x17\x17");
    await vi.waitFor(() => expect(view.draft()).toBe("one "));
  });

  it.each([
    ["Delete", "\x1b[3~", "one two", "one wo"],
    ["Ctrl+Delete", "\x1b[3;5~", "one two", "one "],
    ["Alt+Delete", "\x1b[3;3~", "one two", "one "],
    ["Alt+Delete as Esc and Delete", "\x1b\x1b[3~", "one two", "one "],
    ["Backspace", "\x7f", "one two", "onetwo"],
    ["Alt+Backspace", "\x1b\x7f", "one two", "two"],
  ])("%s in the middle of the text, sent as a terminal sends it", async (_name, sequence, typed, left) => {
    const view = mount();
    view.stdin.write(typed);
    await vi.waitFor(() => expect(view.draft()).toBe(typed));
    for (let step = 0; step < 3; step += 1) view.stdin.write("\x1b[D");
    view.stdin.write(sequence);
    await vi.waitFor(() => expect(view.draft()).toBe(left));
  });

  it("Delete at the end of the text does nothing, and Backspace after it still erases", async () => {
    const view = mount();
    view.stdin.write("abc");
    view.stdin.write("\x1b[3~");
    view.stdin.write("\x7f");
    await vi.waitFor(() => expect(view.draft()).toBe("ab"));
  });

  it("a multi-line paste without paste markers keeps its text and is not sent", async () => {
    const view = mount();
    view.stdin.write("one\rtwo\x7f\r");
    await vi.waitFor(() => expect(view.draft()).toBe("one\ntwo\n"));
    expect(view.onSubmit).not.toHaveBeenCalled();
  });

  it("history search: the typed text, corrected in the same read, picks the entry", async () => {
    const view = mount({ history: ["fix the tests", "hello world"] });
    view.stdin.write("\x12");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("(reverse-i-search)"));
    view.stdin.write("fiz\x7fx\r");
    await vi.waitFor(() => expect(view.draft()).toBe("fix the tests"));
    expect(view.onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ["text and Enter", "/be\r", "/beta"],
    ["text, arrows and Enter", `/${DOWN}${DOWN}\r`, "/gamma"],
    ["a corrected typo and Enter", "/bx\x7fe\r", "/beta"],
  ])("slash suggestions: %s run the command they select", async (_name, keys, sent) => {
    const view = mount({ commandEntries: ["/alpha", "/beta", "/gamma"].map(entry) });
    view.stdin.write(keys);
    await vi.waitFor(() => expect(view.onSubmit).toHaveBeenCalledTimes(1));
    expect(view.onSubmit).toHaveBeenCalledWith(sent);
  });
});

/** Controlled wrapper seeded with a value, for the slash-argument picker (S3). */
function SlashArgHarness(props: { initial: string; onSubmit: (v: string) => void; commandEntries?: readonly SlashMenuEntry[] }) {
  const [value, setValue] = useState(props.initial);
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={props.onSubmit}
      placeholder="type here"
      {...(props.commandEntries !== undefined ? { commandEntries: props.commandEntries } : {})}
    />
  );
}

describe("Composer slash-argument picker (rendered — S3)", () => {
  const ESC = String.fromCharCode(27);
  const DOWN = `${ESC}[B`;

  it("`/effort ` opens a picker of its real values (low/medium/high/xhigh)", () => {
    const { lastFrame } = render(<SlashArgHarness initial="/effort " onSubmit={() => {}} />);
    const f = lastFrame() ?? "";
    expect(f).toContain("low");
    expect(f).toContain("medium");
    expect(f).toContain("high");
    expect(f).toContain("xhigh");
  });

  it("prefix-filters the values as you type (`/effort h` -> only high)", () => {
    const f = render(<SlashArgHarness initial="/effort h" onSubmit={() => {}} />).lastFrame() ?? "";
    expect(f).toContain("high");
    expect(f).not.toContain("medium");
  });

  it("Enter with nothing typed or chosen runs the BARE command, never the highlighted row 0", async () => {
    // It used to submit `/effort low` — a setting change the user neither typed nor selected.
    let submitted = "";
    const { stdin } = render(<SlashArgHarness initial="/effort " onSubmit={(v) => { submitted = v; }} />);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toBe("/effort"));
  });

  it("↓ then Enter submits the chosen value", async () => {
    let submitted = "";
    const { stdin, lastFrame } = render(<SlashArgHarness initial="/effort " onSubmit={(v) => { submitted = v; }} />);
    stdin.write(DOWN);
    stdin.write(DOWN);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("▸ medium")); // active row marker
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toBe("/effort medium"));
  });

  it("digit quick-pick selects the nth value (press 3 -> medium)", async () => {
    let submitted = "";
    const { stdin } = render(<SlashArgHarness initial="/effort " onSubmit={(v) => { submitted = v; }} />);
    stdin.write("3");
    await vi.waitFor(() => expect(submitted).toBe("/effort medium"));
  });

  it("guides workflow route selection for organism/task-tree mode", async () => {
    let submitted = "";
    const { stdin, lastFrame } = render(
      <SlashArgHarness
        initial="/workflow "
        onSubmit={(v) => { submitted = v; }}
        commandEntries={[
          {
            name: "/workflow",
            summary: "choose task routing",
            usage: "/workflow elastic|auto|direct|organism|society",
            effectLabel: "instant — nothing sent to the AI",
            safetyLabel: "No model turn"
          }
        ]}
      />
    );
    const frame = lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(flattened).toContain("choose /workflow value — choose task routing");
    // Legibility overhaul: the arg picker header shows the plain summary; the raw usage string and
    // safety badge chrome are no longer rendered while picking a value.
    expect(flattened).not.toContain("use /workflow elastic|auto|direct|organism|society");
    expect(flattened).not.toContain("No model turn");
    expect(frame).toContain("auto");
    expect(frame).toContain("direct");
    expect(frame).toContain("organism");
    expect(frame).toContain("society");
    expect(frame).toContain("elastic");
    stdin.write("4");
    await vi.waitFor(() => expect(submitted).toBe("/workflow organism"));
  });

  it("guides workflow route aliases with the same value picker", async () => {
    let submitted = "";
    const { stdin, lastFrame } = render(<SlashArgHarness initial="/route el" onSubmit={(v) => { submitted = v; }} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("elastic");
    expect(frame).not.toContain("direct");
    // The hint line names the highlighted value, and Enter runs it (Tab is the key that only fills).
    expect(frame).toContain("⏎ run /route elastic");
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toBe("/route elastic"));
  });

  it("guides society-mode selection for elastic routing", async () => {
    let submitted = "";
    const { stdin, lastFrame } = render(<SlashArgHarness initial="/society-mode e" onSubmit={(v) => { submitted = v; }} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("elastic");
    expect(frame).not.toContain("auto");
    // The hint line names the highlighted value, and Enter runs it (Tab is the key that only fills).
    expect(frame).toContain("⏎ run /society-mode elastic");
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toBe("/society-mode elastic"));
  });

  it("guides permission-mode values instead of requiring exact value memorization", async () => {
    let submitted = "";
    const { stdin, lastFrame } = render(<SlashArgHarness initial="/mode full" onSubmit={(v) => { submitted = v; }} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("full-access");
    expect(frame).not.toContain("auto-edit");
    // full-access widens what Omega may do, so from a partial value the first Enter only fills it in (the
    // hint line says so); with the value whole on the line, the next Enter runs it.
    expect(frame).toContain("⏎ fill /mode full-access");
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("⏎ run /mode full-access"));
    expect(submitted).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 30));
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toBe("/mode full-access"));
  });
});

describe("Composer — I7 reverse history search (rendered)", () => {
  function SearchHarness({ history }: { readonly history: readonly string[] }) {
    const [value, setValue] = useState("");
    return <Composer theme={defaultTuiTheme} value={value} onChange={setValue} onSubmit={() => {}} history={history} />;
  }

  it("Ctrl-R opens the search, typing narrows, Enter loads the match for editing", async () => {
    const { stdin, lastFrame } = render(<SearchHarness history={["fix the tests", "hello world"]} />);
    stdin.write("\x12"); // Ctrl-R
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("(reverse-i-search)"));
    stdin.write("he");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("`he`: hello world"));
    stdin.write("\r"); // accept — loads the match, does NOT submit
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("(reverse-i-search)"));
    expect(lastFrame() ?? "").toContain("› hello world"); // in the composer box, ready to edit
  });

  it("Ctrl-G cancels back to the untouched draft", async () => {
    const { stdin, lastFrame } = render(<SearchHarness history={["hello world"]} />);
    stdin.write("draft");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("draft"));
    stdin.write("\x12");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("(reverse-i-search)"));
    stdin.write("\x07"); // Ctrl-G
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("(reverse-i-search)"));
    expect(lastFrame() ?? "").toContain("draft");
  });

  it("Ctrl-D deletes the selected match without loading it", async () => {
    let deleted: readonly [string, number] | undefined;
    function DeleteHarness() {
      const [value, setValue] = useState("");
      return <Composer theme={defaultTuiTheme} value={value} onChange={setValue} onSubmit={() => {}}
        history={["hello world", "other line"]} onHistoryDelete={(text, index) => { deleted = [text, index]; }} />;
    }
    const { stdin, lastFrame } = render(<DeleteHarness />);
    stdin.write("\x12");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("(reverse-i-search)"));
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello world"));
    stdin.write("\x04"); // Ctrl-D
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("(reverse-i-search)"));
    expect(deleted, "the line and its place in the history").toEqual(["hello world", 0]);
    expect(lastFrame() ?? "").not.toContain("hello world");
  });
});

describe("applyComposerKey — I5 paste chunks", () => {
  it("inserts a multi-line paste at the cursor without submitting", () => {
    const r = applyComposerKey({ value: "ab", historyIndex: 0, cursor: 1 }, "one\r\ntwo", noKeys, []);
    expect(r.value).toBe("aone\ntwob");
    expect(r.submit).toBeUndefined();
    expect(r.cursor).toBe(1 + "one\ntwo".length);
  });

  it("strips bracketed-paste markers and normalizes lone CR to newline", () => {
    const r = applyComposerKey({ value: "", historyIndex: 0 }, "\x1b[200~a\rb\x1b[201~", noKeys, []);
    expect(r.value).toBe("a\nb");
    expect(r.submit).toBeUndefined();
  });

  it("strips bracketed-paste markers after Ink removes the leading ESC", () => {
    const r = applyComposerKey({ value: "", historyIndex: 0 }, "[200~a\rb[201~", noKeys, []);
    expect(r.value).toBe("a\nb");
    expect(r.submit).toBeUndefined();
  });

  it("keeps tabs, rejects other control bytes and escape sequences", () => {
    expect(pasteChunkText("a\tb\nc")).toBe("a\tb\nc");
    expect(pasteChunkText("a\x07b\n")).toBeUndefined();
    expect(pasteChunkText("\x1b[A")).toBeUndefined();
  });

  it("leaves single-line printable runs to the standard insert path", () => {
    expect(pasteChunkText("hello world")).toBeUndefined();
    const r = applyComposerKey({ value: "", historyIndex: 0 }, "hello world", noKeys, []);
    expect(r.value).toBe("hello world");
  });
});

describe("Composer — K2 vim mode (rendered)", () => {
  function VimHarness() {
    const [value, setValue] = useState("");
    return <Composer theme={defaultTuiTheme} value={value} onChange={setValue} onSubmit={() => {}} vimEnabled />;
  }

  it("Esc enters NORMAL (hint flips), x edits, i returns to INSERT", async () => {
    const { stdin, lastFrame } = render(<VimHarness />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- INSERT --"));
    stdin.write("abc");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("abc"));
    stdin.write("\x1b"); // Esc → NORMAL
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- NORMAL --"));
    stdin.write("x"); // delete under cursor (parked on 'c')
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("abc"));
    expect(lastFrame() ?? "").toContain("ab");
    stdin.write("i");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- INSERT --"));
  });

  it("a coalesced NORMAL-mode chunk folds per char (PTY sends 'dd' as ONE input)", async () => {
    const { stdin, lastFrame } = render(<VimHarness />);
    stdin.write("line one");
    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/▍/g, "")).toContain("line one"));
    stdin.write("\x1b");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- NORMAL --"));
    stdin.write("dd"); // one chunk — must clear the line, not be swallowed
    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/▍/g, "")).not.toContain("line one"));
    stdin.write("ihello"); // insert-entering key mid-chunk: the rest types as text
    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/▍/g, "")).toContain("hello"));
    expect(lastFrame() ?? "").toContain("-- INSERT --");
  });

  it("NORMAL mode never types text (letters are motions or swallowed)", async () => {
    const { stdin, lastFrame } = render(<VimHarness />);
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    stdin.write("\x1b");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- NORMAL --"));
    stdin.write("zzqq"); // unknown normal keys
    await new Promise((r) => setTimeout(r, 20));
    // Strip the block cursor (parked ON the 'o', vim-style) before matching the text.
    expect((lastFrame() ?? "").replace(/▍/g, "")).toContain("hello"); // value unchanged
    expect(lastFrame() ?? "").not.toContain("zz");
  });
});

describe("Composer — I6 Ctrl-V clipboard (rendered)", () => {
  function ClipHarness({
    content,
    attachmentsEnabled = true,
  }: {
    readonly content: import("../clipboard.js").TuiClipboardContent;
    readonly attachmentsEnabled?: boolean;
  }) {
    const [value, setValue] = useState("");
    return (
      <Composer
        theme={defaultTuiTheme}
        value={value}
        onChange={setValue}
        onSubmit={() => {}}
        readClipboard={() => content}
        attachmentsEnabled={attachmentsEnabled}
      />
    );
  }

  it("inserts clipboard text at the cursor (newlines normalized)", async () => {
    const { stdin, lastFrame } = render(<ClipHarness content={{ kind: "text", text: "line1\r\nline2" }} />);
    stdin.write("\x16"); // Ctrl-V
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("line1"));
    expect(lastFrame() ?? "").toContain("line2"); // second visual line — the newline survived
  });

  it("inserts an image as a quoted @path mention (attached on submit)", async () => {
    const { stdin, lastFrame } = render(<ClipHarness content={{ kind: "image", path: "/tmp/shot.png" }} />);
    stdin.write("\x16");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('@"/tmp/shot.png"'));
  });

  it("keeps a clipboard image path with spaces in one JSON-quoted mention", async () => {
    const { stdin, lastFrame } = render(<ClipHarness content={{ kind: "image", path: "/tmp/My Image.png" }} />);
    stdin.write("\x16");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('@"/tmp/My Image.png"'));
  });

  it("does not insert a local clipboard image when the surface disables attachments", async () => {
    const { stdin, lastFrame } = render(
      <ClipHarness
        content={{ kind: "image", path: "/tmp/managed-only.png" }}
        attachmentsEnabled={false}
      />
    );
    stdin.write("\x16");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lastFrame() ?? "").not.toContain("managed-only.png");
    expect(lastFrame() ?? "").toContain("› ▍");
  });

  it("empty clipboard is a silent no-op", async () => {
    const { stdin, lastFrame } = render(<ClipHarness content={{ kind: "empty" }} />);
    stdin.write("\x16");
    await new Promise((r) => setTimeout(r, 20));
    expect(lastFrame() ?? "").toContain("› ▍"); // still the empty prompt
  });
});

describe("applyComposerKey — I11 grapheme-aware cursor", () => {
  const family = "👨‍👩‍👧‍👦"; // ZWJ sequence — 11 UTF-16 code units, ONE user-perceived character

  it("backspace deletes a whole emoji cluster", () => {
    const v = `hi${family}`;
    const r = applyComposerKey({ value: v, historyIndex: 0, cursor: v.length }, "", k({ delete: true }), []);
    expect(r.value).toBe("hi");
    expect(r.cursor).toBe(2);
  });

  it("←/→ step over a flag emoji as one column", () => {
    const flag = "🇮🇳";
    const v = `a${flag}b`;
    const left = applyComposerKey({ value: v, historyIndex: 0, cursor: 1 + flag.length }, "", k({ leftArrow: true }), []);
    expect(left.cursor).toBe(1);
    const right = applyComposerKey({ value: v, historyIndex: 0, cursor: 1 }, "", k({ rightArrow: true }), []);
    expect(right.cursor).toBe(1 + flag.length);
  });

  it("a combining-mark pair moves as one grapheme", () => {
    const v = "éx"; // é composed of e + combining acute
    const left = applyComposerKey({ value: v, historyIndex: 0, cursor: 2 }, "", k({ leftArrow: true }), []);
    expect(left.cursor).toBe(0);
  });
});

/** Controlled wrapper for the W2-13 quick-help seam: real value state + an onQuickHelp spy. */
function QuickHelpHarness(props: { onQuickHelp?: () => void; initial?: string }) {
  const [value, setValue] = useState(props.initial ?? "");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={() => {}}
      {...(props.onQuickHelp !== undefined ? { onQuickHelp: props.onQuickHelp } : {})}
    />
  );
}

describe("applyComposerKey — W4-06 kill reporting (feeds the kill ring)", () => {
  it("Ctrl-K reports the cut tail", () => {
    const r = applyComposerKey({ value: "hello world", historyIndex: 0, cursor: 5 }, "k", k({ ctrl: true }), []);
    expect(r.value).toBe("hello");
    expect(r.killed).toBe(" world");
  });

  it("Ctrl-U reports the cut head", () => {
    const r = applyComposerKey({ value: "hello", historyIndex: 0, cursor: 3 }, "u", k({ ctrl: true }), []);
    expect(r.value).toBe("lo");
    expect(r.killed).toBe("hel");
  });

  it("Ctrl-W reports the cut word", () => {
    const r = applyComposerKey({ value: "foo bar baz", historyIndex: 0, cursor: 7 }, "w", k({ ctrl: true }), []);
    expect(r.value).toBe("foo  baz");
    expect(r.killed).toBe("bar");
  });

  it("a cut that removes nothing (Ctrl-K at EOL) reports no killed text", () => {
    const r = applyComposerKey({ value: "hello", historyIndex: 0, cursor: 5 }, "k", k({ ctrl: true }), []);
    expect(r.value).toBe("hello");
    expect(r.killed).toBeUndefined();
  });
});

/** Controlled wrapper; `initial` seeds the buffer (cursor parks at end). Optional paste ledger for W1-13. */
function EditHarness(props: { initial?: string; onSubmit?: (v: string) => void; withPasteLedger?: boolean; theme?: TuiTheme }) {
  const [value, setValue] = useState(props.initial ?? "");
  const ledger = useRef<import("../paste-collapse.js").CollapsedPaste[]>([]);
  return (
    <Composer
      theme={props.theme ?? defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={props.onSubmit ?? (() => {})}
      placeholder="type here"
      {...(props.withPasteLedger ? {
        onPasteCollapsed: (p: import("../paste-collapse.js").CollapsedPaste) => { ledger.current.push(p); },
        pasteLedger: () => ledger.current
      } : {})}
    />
  );
}

/** The composer's input row (the line carrying the `›` prompt) — isolates typed content from the
 * static footer legend, whose words (e.g. "commands", "newline") otherwise satisfy a naive
 * whole-frame `toContain` and mask a stale/raced draft. */
const promptLine = (frame: string): string => frame.split("\n").find((l) => l.includes("›")) ?? "";

describe("Composer — W4-06 kill ring yank (rendered)", () => {
  const CTRL_U = "\x15";
  const CTRL_Y = "\x19";

  it("Ctrl-U cuts the line and Ctrl-Y yanks it back", async () => {
    const { stdin, lastFrame } = render(<EditHarness initial="cut me" />);
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("cut me"));
    stdin.write(CTRL_U);
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("cut me"));
    stdin.write(CTRL_Y);
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("cut me"));
  });

  it("the yank survives a submit (the ring outlives the cleared draft)", async () => {
    let submitted = "";
    const { stdin, lastFrame } = render(<EditHarness initial="recover me" onSubmit={(v) => { submitted = v; }} />);
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("recover me"));
    stdin.write(CTRL_U); // cut → ring
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("recover me"));
    stdin.write("fresh"); // type a new line (avoid footer words like "new")
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("fresh"));
    stdin.write("\r"); // submit — clears the draft
    await vi.waitFor(() => expect(submitted).toBe("fresh"));
    stdin.write(CTRL_Y); // yank across the submit
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("recover me"));
  });
});

describe("Composer — W4-06 undo / redo (rendered)", () => {
  const CTRL_SHIFT_Z = "\x1b[122;6u"; // kitty CSI-u
  const CTRL_REDO = "\x1f"; // Ctrl-_

  it("Ctrl-Shift-Z walks back through per-keystroke edits; Ctrl-_ redoes them", async () => {
    const { stdin, lastFrame } = render(<EditHarness />);
    // Type chars individually so each is its own undo step (a single write coalesces into one insert).
    stdin.write("x");
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("x"));
    stdin.write("y");
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("xy"));
    stdin.write("z");
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("xyz"));
    stdin.write(CTRL_SHIFT_Z); // → "xy"
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("xyz"));
    expect(promptLine(lastFrame() ?? "")).toContain("xy");
    stdin.write(CTRL_SHIFT_Z); // → "x"
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("xy"));
    expect(promptLine(lastFrame() ?? "")).toContain("x");
    stdin.write(CTRL_REDO); // → "xy"
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("xy"));
    stdin.write(CTRL_REDO); // → "xyz"
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("xyz"));
  });
});

describe("Composer — W4-06 paste-collapse token stays atomic under undo/redo/yank (rendered)", () => {
  const CTRL_U = "\x15";
  const CTRL_Y = "\x19";
  const CTRL_SHIFT_Z = "\x1b[122;6u"; // kitty CSI-u
  const CTRL_REDO = "\x1f";
  const bigPaste = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8"; // 8 lines → collapses to one token

  it("undo removes the whole token in one step; redo restores it whole", async () => {
    const { stdin, lastFrame } = render(<EditHarness withPasteLedger />);
    stdin.write(bigPaste);
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("pasted 8 lines"));
    stdin.write(CTRL_SHIFT_Z); // one atomic undo
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("pasted 8 lines"));
    stdin.write(CTRL_REDO); // restores the whole token
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("pasted 8 lines"));
  });

  it("cutting then yanking the token keeps it atomic (exact token substring round-trips)", async () => {
    const { stdin, lastFrame } = render(<EditHarness withPasteLedger />);
    stdin.write(bigPaste);
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("pasted 8 lines"));
    stdin.write(CTRL_U); // cut the whole token line → ring
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("pasted 8 lines"));
    stdin.write(CTRL_Y); // yank it back — still one atomic token
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("pasted 8 lines"));
  });

  it("Ctrl-L expands a paste token in place for inspection", async () => {
    const { stdin, lastFrame } = render(<EditHarness withPasteLedger />);
    stdin.write(bigPaste);
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("pasted 8 lines"));
    stdin.write("\x0c"); // Ctrl-L
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("l1"));
    expect(promptLine(lastFrame() ?? "")).not.toContain("pasted 8 lines");
  });
});

describe("Composer W2-13 — bare `?` on an empty buffer pops quick help", () => {
  it("fires onQuickHelp and does NOT type `?` when the buffer is empty", async () => {
    const onQuickHelp = vi.fn();
    const { stdin, lastFrame } = render(<QuickHelpHarness onQuickHelp={onQuickHelp} />);
    stdin.write("?");
    await vi.waitFor(() => expect(onQuickHelp).toHaveBeenCalledTimes(1));
    expect(lastFrame() ?? "").not.toContain("?");
  });

  it("leaves a mid-text `?` untouched (types it, no quick help)", async () => {
    const onQuickHelp = vi.fn();
    const { stdin, lastFrame } = render(<QuickHelpHarness onQuickHelp={onQuickHelp} initial="why" />);
    stdin.write("?");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("why?"));
    expect(onQuickHelp).not.toHaveBeenCalled();
  });

  it("types `?` verbatim on an empty buffer when no onQuickHelp is wired (fail-safe)", async () => {
    const { stdin, lastFrame } = render(<QuickHelpHarness />);
    stdin.write("?");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("?"));
  });
});

describe("cursor blink cost (WOW-7 — an idle prompt must not repaint forever)", () => {
  // Measured before this change on a real 120x40 PTY, 20s window after a 45s settle: Omega wrote
  // 2,540 B/s and 4.3 frames/s sitting at an EMPTY prompt, while Codex CLI, kimi-code and Hermes all
  // wrote 0 B/s. The cause was this 2 Hz blink re-rendering the whole Ink tree.
  it("an EMPTY composer produces a stable frame — no repaint over four blink periods", () => {
    vi.useFakeTimers();
    try {
      const { lastFrame } = render(
        <Composer theme={defaultTuiTheme} value="" onChange={() => {}} onSubmit={() => {}} placeholder="type a task" />
      );
      const before = lastFrame() ?? "";
      vi.advanceTimersByTime(2000);
      expect(lastFrame() ?? "").toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the resting cursor stays VISIBLE — an empty prompt never looks unfocused", () => {
    vi.useFakeTimers();
    try {
      const { lastFrame } = render(
        <Composer theme={defaultTuiTheme} value="" onChange={() => {}} onSubmit={() => {}} placeholder="type a task" />
      );
      vi.advanceTimersByTime(2000);
      expect(lastFrame() ?? "").toContain("▍");
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms the blink interval ONLY when there is a draft to point at", () => {
    // Asserted on the timer, not the frame: with the caret at end-of-line the toggle is invisible in
    // a trimmed test frame, so a frame diff would pass for the wrong reason. Timer count is the
    // mechanism this change is actually about — an idle session must hold no repaint timer.
    vi.useFakeTimers();
    try {
      const baseline = vi.getTimerCount();
      const view = render(
        <Composer theme={defaultTuiTheme} value="" onChange={() => {}} onSubmit={() => {}} />
      );
      // An idle prompt holds NO repaint timer at all.
      expect(vi.getTimerCount()).toBe(baseline);

      view.rerender(
        <Composer theme={defaultTuiTheme} value="fix the retry wrapper" onChange={() => {}} onSubmit={() => {}} />
      );
      // Typing arms exactly one blink.
      expect(vi.getTimerCount()).toBe(baseline + 1);

      view.rerender(
        <Composer theme={defaultTuiTheme} value="" onChange={() => {}} onSubmit={() => {}} />
      );
      // Clearing the draft releases it — a timer that outlives its reason is the same leak by another name.
      expect(vi.getTimerCount()).toBe(baseline);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a HELD draft's blink self-clears after the rest window — the caret rests VISIBLE, the timer is gone", async () => {
    // The held-draft half of WOW-7: a draft typed and abandoned must not repaint at 2 Hz for hours.
    // Asserted on the timer (the mechanism), plus the resting caret glyph (the affordance).
    vi.useFakeTimers();
    try {
      const baseline = vi.getTimerCount();
      const view = render(
        <Composer theme={defaultTuiTheme} value="fix the retry wrapper" onChange={() => {}} onSubmit={() => {}} />
      );
      // Typing armed exactly one blink…
      expect(vi.getTimerCount()).toBe(baseline + 1);
      // …which is still going a beat before the 30s rest window closes (no mid-thought freeze)…
      vi.advanceTimersByTime(29_000);
      expect(vi.getTimerCount()).toBe(baseline + 1);
      // …and has self-cleared once it does, holding the caret VISIBLE — never hidden.
      vi.advanceTimersByTime(2_000);
      expect(vi.getTimerCount()).toBe(baseline);
      await Promise.resolve(); // let React flush the resting-caret repaint
      expect(view.lastFrame() ?? "").toContain("▍");
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("any edit re-arms the rest window — the blink never freezes mid-composition", () => {
    vi.useFakeTimers();
    try {
      const baseline = vi.getTimerCount();
      const view = render(
        <Composer theme={defaultTuiTheme} value="fix" onChange={() => {}} onSubmit={() => {}} />
      );
      // Idle long enough that an UNTOUCHED draft would have rested…
      vi.advanceTimersByTime(20_000);
      // …but an edit lands first: the window re-arms from that keystroke.
      view.rerender(
        <Composer theme={defaultTuiTheme} value="fix the" onChange={() => {}} onSubmit={() => {}} />
      );
      vi.advanceTimersByTime(20_000); // 40s since mount, 20s since the edit
      expect(vi.getTimerCount()).toBe(baseline + 1);
      // Once the new window closes untouched, the caret rests again.
      vi.advanceTimersByTime(11_000);
      expect(vi.getTimerCount()).toBe(baseline);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("composerLineRuns — mid-line cursor highlights in place", () => {
  it("marks the character under a mid-word cursor without inserting extra characters", () => {
    const plan = composerLineRuns("do", 1);
    expect(plan).toEqual({
      runs: [
        { text: "d", isToken: false, isCursor: false },
        { text: "o", isToken: false, isCursor: true }
      ],
      trailingCursor: false
    });
    expect(plan.runs.map((r) => r.text).join("")).toBe("do");
  });

  it("marks the first character when cursor is at column 0 of non-empty text", () => {
    const plan = composerLineRuns("do", 0);
    expect(plan).toEqual({
      runs: [
        { text: "d", isToken: false, isCursor: true },
        { text: "o", isToken: false, isCursor: false }
      ],
      trailingCursor: false
    });
  });

  it("uses trailingCursor at end-of-line and on empty lines, and no cursor when absent", () => {
    expect(composerLineRuns("do", 2)).toEqual({
      runs: [{ text: "do", isToken: false, isCursor: false }],
      trailingCursor: true
    });
    expect(composerLineRuns("", 0)).toEqual({
      runs: [],
      trailingCursor: true
    });
    expect(composerLineRuns("do", undefined)).toEqual({
      runs: [{ text: "do", isToken: false, isCursor: false }],
      trailingCursor: false
    });
  });

  it("highlights whole grapheme clusters for surrogate pairs, ZWJ emoji, combining marks, and CJK", () => {
    const flag = "🇮🇳";
    const flagPlan = composerLineRuns(`a${flag}b`, 1);
    expect(flagPlan.trailingCursor).toBe(false);
    expect(flagPlan.runs).toEqual([
      { text: "a", isToken: false, isCursor: false },
      { text: flag, isToken: false, isCursor: true },
      { text: "b", isToken: false, isCursor: false }
    ]);
    // Even a mid-surrogate offset snaps to the whole grapheme rather than splitting UTF-16 code units.
    expect(composerLineRuns(`a${flag}b`, 2)).toEqual(flagPlan);

    const family = "👨‍👩‍👧‍👦";
    const familyPlan = composerLineRuns(`hi${family}!`, 2);
    expect(familyPlan.runs).toEqual([
      { text: "hi", isToken: false, isCursor: false },
      { text: family, isToken: false, isCursor: true },
      { text: "!", isToken: false, isCursor: false }
    ]);

    const combining = "e\u0301x";
    expect(composerLineRuns(combining, 0).runs).toEqual([
      { text: "e\u0301", isToken: false, isCursor: true },
      { text: "x", isToken: false, isCursor: false }
    ]);

    expect(composerLineRuns("你好", 1).runs).toEqual([
      { text: "你", isToken: false, isCursor: false },
      { text: "好", isToken: false, isCursor: true }
    ]);

    expect(composerLineRuns("a\u200bb", 1).runs).toEqual([
      { text: "a", isToken: false, isCursor: false },
      { text: "\u200b", isToken: false, isCursor: true },
      { text: "b", isToken: false, isCursor: false }
    ]);
  });

  it("preserves paste-token styling across the entire token when the cursor rests on it", () => {
    const token = "[pasted 8 lines — sent in full]";
    const line = `fix ${token} now`;
    const plan = composerLineRuns(line, 4);
    expect(plan.trailingCursor).toBe(false);
    expect(plan.runs).toEqual([
      { text: "fix ", isToken: false, isCursor: false },
      { text: "[", isToken: true, isCursor: true },
      { text: token.slice(1), isToken: true, isCursor: false },
      { text: " now", isToken: false, isCursor: false }
    ]);
    expect(plan.runs.map((r) => r.text).join("")).toBe(line);
  });
});

describe("Composer — mid-line cursor fallback when ANSI styling is disabled", () => {
  const LEFT = "\x1b[D";
  const RIGHT = "\x1b[C";
  const UP = "\x1b[A";
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

  it("keeps a mid-word cursor visibly marked when ANSI inverse is unavailable and never inserts a phantom space on blink-off", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { stdin, lastFrame, unmount } = render(<EditHarness initial="do" />);
      await flush();
      // Cursor starts at end-of-line: trailing glyph is present on blink-on.
      expect(promptLine(lastFrame() ?? "")).toContain("› do▍");

      // Move cursor left onto 'o' (mid-word): under chalk level 0 (no SGR 7), fallback glyph keeps
      // the caret visible before 'o' rather than rendering invisible plain text.
      stdin.write(LEFT);
      await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("› d▍o"));
      const blinkOnLine = promptLine(lastFrame() ?? "");
      expect(blinkOnLine).not.toContain("d o");

      // Advance one 500ms blink tick to blink-off: caret clears and word stays intact with zero phantom space.
      vi.advanceTimersByTime(500);
      await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("▍"));
      const blinkOffLine = promptLine(lastFrame() ?? "");
      expect(blinkOffLine).toContain("› do");
      expect(blinkOffLine).not.toContain("d o");

      // Moving left onto 'd' during a blink-off beat immediately reveals the caret at column 0.
      stdin.write(LEFT);
      await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("› ▍do"));

      // Moving right twice back to end-of-line restores the trailing caret cleanly.
      stdin.write(RIGHT);
      stdin.write(RIGHT);
      await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("› do▍"));
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps end-of-line and empty-draft cursors intact without shifting text", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const emptyView = render(<EditHarness initial="" />);
      await flush();
      expect(promptLine(emptyView.lastFrame() ?? "")).toContain("› ▍type here");
      emptyView.unmount();

      const view = render(<EditHarness initial="word" />);
      await flush();
      expect(promptLine(view.lastFrame() ?? "")).toContain("› word▍");
      vi.advanceTimersByTime(500); // blink-off at EOL
      await vi.waitFor(() => expect(promptLine(view.lastFrame() ?? "")).not.toContain("▍"));
      expect(promptLine(view.lastFrame() ?? "")).toContain("› word");
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles multi-line, wide-char CJK, and surrogate-pair emoji mid-line cursors visibly without phantom spaces", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const multi = render(<EditHarness initial={"alpha\nbeta"} />);
      await flush();
      multi.stdin.write(LEFT); // cursor onto 'a' of "beta"
      multi.stdin.write(UP);   // cursor onto 'h' of "alpha"
      await vi.waitFor(() => expect(multi.lastFrame() ?? "").toContain("alp▍ha"));
      const onFrame = multi.lastFrame() ?? "";
      expect(onFrame).toContain("alp▍ha");
      expect(onFrame).toContain("beta");
      vi.advanceTimersByTime(500); // blink-off
      await vi.waitFor(() => expect(multi.lastFrame() ?? "").not.toContain("▍"));
      const offFrame = multi.lastFrame() ?? "";
      expect(offFrame).toContain("alpha");
      expect(offFrame).toContain("beta");
      expect(offFrame).not.toContain("alp ha");
      multi.unmount();

      const flag = "🇮🇳";
      const unicode = render(<EditHarness initial={`你${flag}好`} />);
      await flush();
      unicode.stdin.write(LEFT); // onto '好'
      unicode.stdin.write(LEFT); // onto '🇮🇳'
      await vi.waitFor(() => expect(promptLine(unicode.lastFrame() ?? "")).toContain(`› 你▍${flag}好`));
      vi.advanceTimersByTime(500);
      await vi.waitFor(() => expect(promptLine(unicode.lastFrame() ?? "")).not.toContain("▍"));
      expect(promptLine(unicode.lastFrame() ?? "")).toContain(`› 你${flag}好`);
      unicode.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps mid-line cursor visible under NO_COLOR + plainTuiTheme (and zero-width graphemes) with no phantom space on blink-off", async () => {
    vi.stubEnv("NO_COLOR", "1");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { stdin, lastFrame, unmount } = render(<EditHarness initial="do" theme={plainTuiTheme} />);
      await flush();
      expect(promptLine(lastFrame() ?? "")).toContain("› do▍");

      stdin.write(LEFT);
      await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("› d▍o"));
      expect(promptLine(lastFrame() ?? "")).not.toContain("d o");

      vi.advanceTimersByTime(500);
      await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("▍"));
      const offLine = promptLine(lastFrame() ?? "");
      expect(offLine).toContain("› do");
      expect(offLine).not.toContain("d o");
      unmount();

      const zw = render(<EditHarness initial={"a\u200bb"} theme={plainTuiTheme} />);
      await flush();
      zw.stdin.write(LEFT); // onto 'b'
      zw.stdin.write(LEFT); // onto U+200B
      await vi.waitFor(() => expect(promptLine(zw.lastFrame() ?? "")).toContain("› a▍\u200bb"));
      vi.advanceTimersByTime(500);
      await vi.waitFor(() => expect(promptLine(zw.lastFrame() ?? "")).not.toContain("▍"));
      expect(promptLine(zw.lastFrame() ?? "")).toContain("› a\u200bb");
      expect(promptLine(zw.lastFrame() ?? "")).not.toContain("a \u200bb");
      zw.unmount();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});

describe("Composer undo is Ctrl-Shift-Z, and plain Ctrl-Z where the chat cannot suspend", () => {
  function UndoHarness(props: { onSuspend?: () => boolean }) {
    const [value, setValue] = useState("");
    return <Composer theme={defaultTuiTheme} value={value} onChange={setValue} onSubmit={() => {}} placeholder="type here" {...props} />;
  }
  const typeAb = async (stdin: { write: (data: string) => void }, lastFrame: () => string | undefined) => {
    stdin.write("a");
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("a"));
    stdin.write("b");
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).toContain("ab"));
  };

  // Kitty reports the chord as `z` + shift; xterm modifyOtherKeys (`ESC[27;6;90~`, rewritten by the input
  // guard) and kitty's text field report it as `Z`. Both spellings must undo.
  it.each([["kitty", "\x1b[122;6u"], ["uppercase report", "\x1b[90;6u"]])("Ctrl-Shift-Z (%s) undoes, and never suspends", async (_name, chord) => {
    const onSuspend = vi.fn(() => true);
    const { stdin, lastFrame } = render(<UndoHarness onSuspend={onSuspend} />);
    await typeAb(stdin, lastFrame);
    stdin.write(chord);
    await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("ab"));
    expect(promptLine(lastFrame() ?? "")).toContain("a");
    expect(onSuspend).not.toHaveBeenCalled();
  });

  it("plain Ctrl-Z undoes when no suspend took it, and leaves the draft alone when one did", async () => {
    for (const onSuspend of [undefined, vi.fn(() => false), vi.fn(() => true)]) {
      const { stdin, lastFrame, unmount } = render(<UndoHarness {...(onSuspend === undefined ? {} : { onSuspend })} />);
      await typeAb(stdin, lastFrame);
      stdin.write("\x1a");
      if (onSuspend !== undefined) await vi.waitFor(() => expect(onSuspend).toHaveBeenCalledTimes(1));
      if (onSuspend?.mock.results[0]?.value === true) {
        await new Promise((r) => setTimeout(r, 60));
        expect(promptLine(lastFrame() ?? "")).toContain("ab");
      } else {
        await vi.waitFor(() => expect(promptLine(lastFrame() ?? "")).not.toContain("ab"));
        expect(promptLine(lastFrame() ?? "")).toContain("a");
      }
      unmount();
    }
  });
});
