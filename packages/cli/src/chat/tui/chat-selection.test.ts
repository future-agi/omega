import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatSelection,
  cleanCopiedSelection,
  extractCleanDrawnText,
  type MarkedChat,
  stripDecorativeGutter,
} from "./chat-selection.js";
import type { DrawnRows } from "./drawn-text.js";

/** A chat of one message that begins in the first row of the terminal. */
function chatOf(...first: readonly string[]) {
  let rows = first;
  const drawn = (): DrawnRows => rows.map((text) => [{ x: 1, text, goesOn: false }]);
  const said: string[] = [];
  const chat: MarkedChat = {
    pointAt: (row) => ({ id: "a", row }),
    window: () => ({ top: 0, rows: rows.length }),
    drawn: () => ["a"],
    textOf: () => drawn(),
    order: () => 0,
    between: () => ["a"],
    scrollBy: () => false,
    hold: () => {},
    repaint: () => {},
    copy: () => ["Copied"],
    columns: () => 40,
    foundMoved: (from, to) => said.push(`moved ${from.row}:${from.col}-${to.col}`),
    foundLost: () => said.push("lost"),
    rests: (isResting) => said.push(isResting ? "rests" : "moves"),
  };
  const selection = new ChatSelection(chat);
  return {
    selection,
    said,
    becomes: (...now: readonly string[]) => {
      rows = now;
      return selection.stay();
    },
    /** The words that are shown reversed. */
    lit: () =>
      [
        ...selection
          .paint(rows.map((row) => ` ${row}`).join("\n"))
          // biome-ignore lint/suspicious/noControlCharactersInRegex: the code for reversed words is looked for
          .matchAll(/\u001B\[7m(.*?)\u001B\[27m/gu),
      ]
        .map(([, words]) => words)
        .join("|"),
  };
}

describe("found words while the text above them changes", () => {
  it("go along with their text, and light up no other words when they are gone", () => {
    const { selection, said, becomes, lit } = chatOf("one line", "the pear is here", "more");
    selection.showFound({ id: "a", row: 1, col: 5 }, { id: "a", row: 1, col: 8 });
    expect(lit()).toBe("pear");
    expect(becomes("one", "line", "the pear is here", "more")).toBe(1);
    expect(lit()).toBe("pear");
    expect(said).toEqual(["moved 2:5-8"]);
    expect(becomes("quite", "other", "words stand here", "now")).toBe(0);
    expect(lit()).toBe("");
    expect(said).toEqual(["moved 2:5-8", "lost"]);
    becomes("and", "again", "other words here", "now");
    expect(said).toHaveLength(2);
  });
});

describe("a button that is held", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says when the pointer has rested for two seconds, and when it moves again; nothing after the button is up", () => {
    const { selection, said } = chatOf("one line", "the pear is here");
    const mouse = (kind: "press" | "drag" | "release", col: number) =>
      selection.mouse({ kind, button: "left", col, row: 2 } as never);
    mouse("press", 6);
    vi.advanceTimersByTime(1500);
    mouse("drag", 8);
    vi.advanceTimersByTime(1500);
    expect(said).not.toContain("rests");
    vi.advanceTimersByTime(600);
    expect(said.at(-1)).toBe("rests");
    mouse("drag", 9);
    expect(said.at(-1)).toBe("moves");
    mouse("release", 9);
    vi.advanceTimersByTime(5000);
    expect(said.filter((one) => one === "rests")).toHaveLength(1);
  });
});

describe("soft-wrap-aware copy & decorative gutter stripping (beating Claude Code #18170)", () => {
  it("strips decorative rails, bullets, tree prefixes, and line numbers while preserving code indentation", () => {
    const codeWithLineNumbers = [
      "  10 │ function greet(name: string): string {",
      "  11 │   if (name.length > 0) {",
      "  12 │     return `Hello, ${name}!`;",
      "  13 │   }",
      "  14 │   return 'hi';",
      "  15 │ }",
    ].join("\n");

    const cleaned = cleanCopiedSelection(codeWithLineNumbers);
    expect(cleaned).toBe(
      [
        "function greet(name: string): string {",
        "  if (name.length > 0) {",
        "    return `Hello, ${name}!`;",
        "  }",
        "  return 'hi';",
        "}",
      ].join("\n"),
    );
    expect(cleaned).not.toMatch(/[│┃•]/u);
    expect(cleaned).not.toMatch(/^\s*1[0-5]\b/mu);
  });

  it("strips prose gutters (│, ┃, • , ├─, └─, box borders, outer margins) and trailing spaces without leaking chrome", () => {
    const chromeWrapped = [
      "  ╭────────────────────────────────────╮",
      "  │ • First bullet summary line   │",
      "  │ ├─ Child tool node output     │",
      "  │ └─ Final leaf result          │",
      "  ┃ Blockquote style line         ",
      "  ╰────────────────────────────────────╯",
    ].join("\n");

    const cleaned = cleanCopiedSelection(chromeWrapped);
    expect(cleaned).toBe(
      [
        "First bullet summary line",
        "Child tool node output",
        "Final leaf result",
        "Blockquote style line",
      ].join("\n"),
    );
    expect(cleaned).not.toMatch(/[│┃•├└╭╰]/u);
    // Zero trailing whitespace on any line
    for (const line of cleaned.split("\n")) {
      expect(line).toBe(line.trimEnd());
    }
  });

  it("joins soft-wrapped prose lines cleanly while preserving hard newlines and fenced code-block newlines", () => {
    const drawn: DrawnRows = [
      [
        { x: 0, text: "│ ", goesOn: false },
        { x: 2, text: "This long prose paragraph was soft-wrapped by the", goesOn: true },
      ],
      [
        { x: 0, text: "│ ", goesOn: false },
        { x: 2, text: "terminal width and should copy as a single sentence.", goesOn: false },
      ],
      [{ x: 0, text: "│ ", goesOn: false }],
      [
        { x: 0, text: "│ ", goesOn: false },
        { x: 2, text: "```ts", goesOn: false },
      ],
      [
        { x: 0, text: "│ ", goesOn: false },
        { x: 2, text: "function add(a: number, b: number) {", goesOn: false },
      ],
      [
        { x: 0, text: "│ ", goesOn: false },
        { x: 2, text: "  return a + b;", goesOn: false },
      ],
      [
        { x: 0, text: "│ ", goesOn: false },
        { x: 2, text: "}", goesOn: false },
      ],
      [
        { x: 0, text: "│ ", goesOn: false },
        { x: 2, text: "```", goesOn: false },
      ],
    ];

    const copied = extractCleanDrawnText(drawn, { row: 0, col: 0 });
    expect(copied).toBe(
      [
        "This long prose paragraph was soft-wrapped by the terminal width and should copy as a single sentence.",
        "",
        "```ts",
        "function add(a: number, b: number) {",
        "  return a + b;",
        "}",
        "```",
      ].join("\n"),
    );
    expect(copied).not.toContain("│");
  });

  it("preserves Markdown ordered lists while stripping single-line gutters cleanly", () => {
    expect(stripDecorativeGutter("  • Hello world")).toBe("Hello world");
    expect(stripDecorativeGutter("  ├─ Item A")).toBe("Item A");
    expect(stripDecorativeGutter("  └─ Item B")).toBe("Item B");
    expect(cleanCopiedSelection("1. First item\n2. Second item")).toBe("1. First item\n2. Second item");
  });
});

describe("Vim-like keyboard Select Mode & copyOnSelect toggle", () => {
  function selectChat(
    lines: readonly string[],
    options: { readonly copyOnSelect?: boolean; readonly rawText?: string } = {},
  ) {
    const drawn: DrawnRows = lines.map((text) => [{ x: 0, text, goesOn: false }]);
    const copied: string[] = [];
    let held = false;
    const chat: MarkedChat = {
      pointAt: (row) => (row >= 0 && row < lines.length ? { id: "m1", row } : undefined),
      window: () => ({ top: 0, rows: lines.length }),
      drawn: () => ["m1"],
      textOf: () => drawn,
      ...(options.rawText !== undefined ? { rawTextOf: () => options.rawText } : {}),
      order: () => 0,
      between: () => ["m1"],
      scrollBy: () => false,
      hold: (h) => void (held = h),
      repaint: () => {},
      copy: (text) => (copied.push(text), ["Copied"]),
      ...(options.copyOnSelect !== undefined ? { copyOnSelect: options.copyOnSelect } : {}),
      columns: () => 60,
    };
    const selection = new ChatSelection(chat);
    const paintLit = () =>
      [
        ...selection
          .paint(lines.join("\n"))
          // biome-ignore lint/suspicious/noControlCharactersInRegex: inspecting ANSI reverse highlight
          .matchAll(/\u001B\[7m(.*?)\u001B\[27m/gu),
      ]
        .map(([, seg]) => seg)
        .join("|");
    return { selection, copied, isHeld: () => held, paintLit };
  }

  it("enters Select Mode on Ctrl+Space or v, moves with j/k/w/b, highlights range, and yanks clean text with y", () => {
    const { selection, copied, isHeld, paintLit } = selectChat([
      "│ alpha beta gamma",
      "│ delta epsilon zeta",
    ]);

    expect(selection.isSelectMode).toBe(false);
    // Enter visual select mode with Ctrl+Space
    expect(selection.handleSelectModeKey(" ", { ctrl: true })).toBe(true);
    expect(selection.isSelectMode).toBe(true);
    expect(isHeld()).toBe(true);

    // Move forward by words (`w`) and down a row (`j`), then back a word (`b`)
    selection.handleSelectModeKey("w");
    selection.handleSelectModeKey("j");
    selection.handleSelectModeKey("w");
    selection.handleSelectModeKey("b");

    // Visual highlight is painted onto the terminal rows
    expect(paintLit().length).toBeGreaterThan(0);

    // Yank with `y` copies clean gutter-stripped text and exits Select Mode
    expect(selection.handleSelectModeKey("y")).toBe(true);
    expect(selection.isSelectMode).toBe(false);
    expect(isHeld()).toBe(false);
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain("alpha beta gamma");
    expect(copied[0]).not.toContain("│");
  });

  it("yanks exact raw Markdown in full-message visual-line mode and exits cleanly on Esc", () => {
    const rawMd = "## Heading\n\n```ts\nconst ok = true;\n```";
    const { selection, copied } = selectChat(["Heading", "const ok = true;"], { rawText: rawMd });

    expect(selection.handleSelectModeKey("V")).toBe(true);
    expect(selection.selectModeKind).toBe("visual-line");
    selection.handleSelectModeKey("j");
    selection.handleSelectModeKey("y");
    expect(copied).toEqual([rawMd]);

    // Esc exits without copying
    selection.handleSelectModeKey("v");
    expect(selection.isSelectMode).toBe(true);
    selection.handleSelectModeKey("", { escape: true });
    expect(selection.isSelectMode).toBe(false);
    expect(copied).toHaveLength(1);
  });

  it("respects copyOnSelect=false on mouse release while keeping explicit copySeen working", () => {
    const { selection, copied } = selectChat(["select this phrase here"], { copyOnSelect: false });
    selection.mouse({ kind: "press", button: "left", col: 1, row: 1 });
    selection.mouse({ kind: "drag", button: "left", col: 11, row: 1 });
    selection.mouse({ kind: "release", button: "left", col: 11, row: 1 });
    expect(copied).toEqual([]);
    expect(selection.isMarked).toBe(true);
    expect(selection.copySeen()).toBe(true);
    expect(copied).toEqual(["select this"]);
  });
});
