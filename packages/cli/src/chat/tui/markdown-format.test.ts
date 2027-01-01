import { describe, expect, it } from "vitest";
import { unifiedDiff } from "@omega/core";
import { paintedInlineText } from "./inline-markdown.js";
import { splitInlineMath } from "./math-format.js";
import { resolveLinkReferences, parseTableAt, tableColumnWidths, padCell, tintCodeLine, diffLineKind, annotateDiffLines, looksLikeDiff, summarizeDiff, diffFileStateLabel, prepareToolDiff, diffHeaderPath, parseListItem, isThematicBreak, sanitizeLinkUrl, osc8Link, supportsHyperlinks, parseQuote, parseFenceOpen, stripFenceIndent, fenceBareJson, unwrapMarkdownFence, wrapCellText, renderTableLines, layTable, codeFile, codeLanguageLabel, withEvenGaps, type TableLine, visibleInlineText, terminalDisplayWidth } from "./markdown-format.js";

/** Flatten one laid-out table line to its visible text. */
const lineText = (l: TableLine): string => l.segments.map((s) => s.text).join("");

/** A model's answer to "give me a running plan for every day of the week". */
const RUNNING_PLAN = [
  "| Day | Workout |",
  "|---|---|",
  "| **Monday** | **Easy run:** 20–30 minutes at a conversational pace |",
  "| **Tuesday** | **Strength or cross-training:** 30 minutes—squats, lunges, calf raises, planks, and cycling or swimming |",
  "| **Wednesday** | **Intervals:** 5-minute warm-up, then 6 × 1 minute brisk running / 2 minutes easy walking or jogging, followed by a cool-down |",
  "| **Thursday** | **Rest or gentle recovery:** 20–30-minute walk and light stretching |",
  "| **Friday** | **Easy run:** 25–35 minutes relaxed |",
  "| **Saturday** | **Long easy run:** 35–50 minutes; increase gradually, not more than about 10% per week |",
  "| **Sunday** | **Rest:** Complete rest or gentle mobility work |",
];

describe("parseTableAt", () => {
  const lines = [
    "| Name | Role |",
    "|------|:----:|",
    "| Ada  | eng  |",
    "| Lin  | pm   |",
    "",
    "after"
  ];

  it("parses headers, alignment, rows and the resume index", () => {
    const t = parseTableAt(lines, 0)!;
    expect(t).not.toBeNull();
    expect(t.headers).toEqual(["Name", "Role"]);
    expect(t.align).toEqual(["left", "center"]);
    expect(t.rows).toEqual([["Ada", "eng"], ["Lin", "pm"]]);
    expect(t.next).toBe(4); // stops at the blank line
  });

  it("returns null when the second line is not a delimiter", () => {
    expect(parseTableAt(["| a | b |", "| c | d |"], 0)).toBeNull();
    expect(parseTableAt(["plain text", "more"], 0)).toBeNull();
  });

  it("tolerates missing outer pipes", () => {
    const t = parseTableAt(["a | b", "---|---", "1 | 2"], 0)!;
    expect(t.headers).toEqual(["a", "b"]);
    expect(t.rows).toEqual([["1", "2"]]);
  });
});

describe("tableColumnWidths + padCell", () => {
  it("widths are the max cell width per column", () => {
    const t = parseTableAt(["| Name | Role |", "|---|---|", "| Ada | engineer |"], 0)!;
    expect(tableColumnWidths(t)).toEqual([4, 8]); // "Name"=4, "engineer"=8
  });
  it("pads per alignment", () => {
    expect(padCell("hi", 5, "left")).toBe("hi   ");
    expect(padCell("hi", 5, "right")).toBe("   hi");
    expect(padCell("hi", 6, "center")).toBe("  hi  ");
    expect(padCell("toolong", 3, "left")).toBe("toolong"); // never truncates
  });
});

describe("fenceBareJson", () => {
  it("wraps a whole-message JSON object so markdown cannot eat it", () => {
    expect(fenceBareJson('{"name":"omega","ok":true}')).toBe("```json\n{\"name\":\"omega\",\"ok\":true}\n```");
  });

  it("wraps a JSON array the same way", () => {
    expect(fenceBareJson("[1, 2]")).toBe("```json\n[1, 2]\n```");
  });

  it("leaves prose, already-fenced JSON, and invalid JSON alone", () => {
    expect(fenceBareJson("here is {not json")).toBe("here is {not json");
    expect(fenceBareJson("```json\n{\"a\":1}\n```")).toBe("```json\n{\"a\":1}\n```");
    expect(fenceBareJson("see {\"a\":1} in prose")).toBe("see {\"a\":1} in prose");
  });

  it("fences pretty JSON whose values contain pipes so markdown cannot turn them into a table", () => {
    const raw = '{\n  "pipe": "a | b"\n}';
    expect(fenceBareJson(raw)).toBe("```json\n" + raw + "\n```");
  });

  it("trims wrapping whitespace but keeps the document bytes inside the fence", () => {
    expect(fenceBareJson('  {"ok":true}  ')).toBe("```json\n{\"ok\":true}\n```");
  });
});

describe("unwrapMarkdownFence (W2-14 — ```md wrapper unwrap)", () => {
  it("unwraps a whole-message ```md wrapper (opener + trailing closer stripped)", () => {
    expect(unwrapMarkdownFence("```md\n# Title\nbody\n```")).toBe("# Title\nbody");
    expect(unwrapMarkdownFence("```markdown\n# T\n```")).toBe("# T");
    expect(unwrapMarkdownFence("~~~markdown\nprose\n~~~")).toBe("prose");
    expect(unwrapMarkdownFence("```MD\nupper\n```")).toBe("upper"); // case-insensitive info string
  });

  it("unwraps an opener with no closer yet (mid-stream) by stripping just the opener", () => {
    expect(unwrapMarkdownFence("```md\n# Title\nprose")).toBe("# Title\nprose");
  });

  it("keeps an inner code fence balanced when stripping the outer closer", () => {
    expect(unwrapMarkdownFence("```md\na\n```ts\nb\n```\n```")).toBe("a\n```ts\nb\n```");
  });

  it("does NOT steal an inner fence's closer when the outer closer is missing", () => {
    // The final ``` closes the inner ts block; stripping it would leave the fence open.
    expect(unwrapMarkdownFence("```md\na\n```ts\nb\n```")).toBe("a\n```ts\nb\n```");
  });

  it("leaves non-wrapper text alone", () => {
    expect(unwrapMarkdownFence("```ts\nconst x = 1\n```")).toBe("```ts\nconst x = 1\n```"); // not md
    expect(unwrapMarkdownFence("intro\n```md\nx\n```")).toBe("intro\n```md\nx\n```"); // not first line
    expect(unwrapMarkdownFence("plain prose")).toBe("plain prose");
    expect(unwrapMarkdownFence("")).toBe("");
  });
});

describe("wrapCellText (W2-14)", () => {
  it("word-wraps to the width and keeps every word", () => {
    expect(wrapCellText("one two three four", 9)).toEqual(["one two", "three", "four"]);
  });
  it("hard-breaks a token longer than the width", () => {
    expect(wrapCellText("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  });
  it("empty text still yields one (empty) line", () => {
    expect(wrapCellText("", 10)).toEqual([""]);
    expect(wrapCellText("   ", 10)).toEqual([""]);
  });
});

describe("wrapCellText with inline math", () => {
  /** What the renderer paints: math split out first, prose through the inline parser. */
  const painted = (line: string): string =>
    splitInlineMath(line).map((seg) => (seg.kind === "math" ? seg.value : paintedInlineText(seg.value))).join("");

  it("does not turn escaped dollars into math", () => {
    const lines = wrapCellText("\\$x\\$ **b**", 20);
    expect(lines.every((l) => splitInlineMath(l).every((seg) => seg.kind === "text"))).toBe(true);
    expect(lines.map(painted).join(" ")).toBe("$x$ b");
  });

  it("never breaks a formula across lines", () => {
    const lines = wrapCellText("**x** $a + b$ y", 7);
    expect(lines).toContain("$a + b$");
    expect(lines.map(painted).join(" ")).toBe("x a + b y");
  });
});

describe("wrapCellText with inline markdown", () => {
  it("keeps literal asterisks literal when wrapping", () => {
    const lines = wrapCellText("2 * 3 * 4 and **x**", 6);
    expect(lines.map(paintedInlineText).join(" ")).toBe("2 * 3 * 4 and x");
  });

  it("lays out the wrapped-table repro without split markers", () => {
    const table = parseTableAt(["| Name | Notes |", "|---|---|", "| **TypeScript** | a **very important** note about things that wrap around |"], 0)!;
    const laid = renderTableLines(table, 30);
    expect(laid.strategy).toBe("wrap");
    for (const line of laid.lines) {
      for (const seg of line.segments) {
        if (seg.kind !== "border") expect(paintedInlineText(seg.text)).not.toMatch(/[*`]/);
      }
    }
  });
});

describe("resolveLinkReferences", () => {
  it("rewrites used references and drops their definitions", () => {
    expect(resolveLinkReferences(["See [ref][r1], [R1][] and [r1].", "", "[r1]: https://a.test/x"])).toEqual([
      "See [ref](https://a.test/x), [R1](https://a.test/x) and [r1](https://a.test/x).",
      ""
    ]);
  });

  it("keeps unused definitions, non-link lookalikes and fenced lines", () => {
    const lines = ["[1]: https://a.test", "[Note]: important", "```", "[x]: https://b.test", "```", "[x] and `[x]`"];
    expect(resolveLinkReferences(lines)).toEqual(lines);
  });
});

describe("layTable: a table of an answer", () => {
  const rowsOf = (lines: readonly string[], room: number): readonly string[] =>
    layTable(parseTableAt(lines, 0)!, room).rows.map((row) => row.pieces.map(({ text }) => visibleInlineText(text)).join("").trimEnd());
  const WAYS = [
    "| Way | Requests | Time | If one price is missing |",
    "|---|---|---|---|",
    "| one after the other, as it is now | 9 | 1,840 ms | the order stops there |",
    "| **all at once** | 1 | 210 ms | only that item is named |",
  ];

  it("is as wide as its words, with numbers at the right though the model did not say so", () => {
    expect(rowsOf(WAYS, 108)).toEqual([
      "┌───────────────────────────────────┬──────────┬──────────┬─────────────────────────┐",
      "│ Way                               │ Requests │     Time │ If one price is missing │",
      "├───────────────────────────────────┼──────────┼──────────┼─────────────────────────┤",
      "│ one after the other, as it is now │        9 │ 1,840 ms │ the order stops there   │",
      "│ all at once                       │        1 │   210 ms │ only that item is named │",
      "└───────────────────────────────────┴──────────┴──────────┴─────────────────────────┘",
    ]);
  });

  it("moves nothing up or down when a later row comes, and the first row alone says where numbers stand", () => {
    const later = [...WAYS, "| none | - | n/a | nothing |"];
    expect(rowsOf(later, 108).slice(0, 5)).toEqual(rowsOf(WAYS, 108).slice(0, 5));
    expect(rowsOf(later, 108).at(-2)).toBe("│ none                              │        - │      n/a │ nothing                 │");
    expect(rowsOf(WAYS.slice(0, 2), 108)).toEqual([
      "┌─────┬──────────┬──────┬─────────────────────────┐",
      "│ Way │ Requests │ Time │ If one price is missing │",
      "├─────┼──────────┼──────┼─────────────────────────┤",
      "└─────┴──────────┴──────┴─────────────────────────┘",
    ]);
  });

  it("folds the longest column first, with room round a row of more lines", () => {
    const folded = rowsOf(WAYS, 74);
    expect(folded[0]).toMatch(/^┌─+┬─+┬─+┬─+┐$/u);
    expect(folded[1]).toMatch(/^│ Way +│ Requests │ +Time │ If one price is missing │$/u);
    expect(folded.some((line) => line.includes("one after the other"))).toBe(true);
    expect(folded.some((line) => line.includes("all at once"))).toBe(true);
    expect(folded.at(-1)).toMatch(/^└─+┴─+┴─+┴─+┘$/u);
  });

  it("becomes entries where columns do not read, and says every value with its name", () => {
    expect(rowsOf(WAYS, 56)).toEqual([
      "one after the other, as it is now",
      "Requests                  9",
      "Time                      1,840 ms",
      "If one price is missing   the order stops there",
      "",
      "all at once",
      "Requests                  1",
      "Time                      210 ms",
      "If one price is missing   only that item is named",
    ]);
  });

  it("loses no word in any width", () => {
    const words = (text: string): string => visibleInlineText(text).replace(/[\s|:\-┌┐└┘─│┬┴├┼┤]/gu, "").split("").sort().join("");
    const table = parseTableAt(RUNNING_PLAN, 0)!;
    for (let room = 20; room <= 108; room += 1) {
      const laid = layTable(table, room);
      const text = laid.rows.map((row) => row.pieces.map((piece) => visibleInlineText(piece.text)).join("")).join("");
      for (const [day, workout] of table.rows) {
        for (const word of visibleInlineText(`${day} ${workout}`).split(/\s+/u).filter((one) => one.length < 12)) expect(text).toContain(word);
      }
      if (laid.cells !== undefined) expect(words(text)).toBe(words(RUNNING_PLAN.filter((_, k) => k !== 1).join("")));
      for (const row of laid.rows) expect(terminalDisplayWidth(row.pieces.map((piece) => visibleInlineText(piece.text)).join(""))).toBeLessThanOrEqual(room);
    }
  });

  it("switches a 3+-column table to entries when folding would wrap a cell into 3 or more rows", () => {
    const dense = parseTableAt([
      "| File | Change | Impact |",
      "|---|---|---|",
      "| src/checkout.ts | batch requests together so one order needs a single round trip | 8x faster |",
    ], 0)!;
    const laid = layTable(dense, 60);
    expect(laid.cells).toBeUndefined();
    const flat = laid.rows.map((r) => r.pieces.map((p) => p.text).join("").trimEnd());
    expect(flat[0]).toBe("src/checkout.ts");
    expect(flat.some((line) => line.startsWith("Change") && line.includes("batch requests"))).toBe(true);
    expect(flat.some((line) => line.startsWith("Impact") && line.includes("8x faster"))).toBe(true);
  });

  it("splits <br> and <br/> tags into stacked sub-lines inside table cells without touching inline code", () => {
    const withBr = parseTableAt([
      "| Source | Detail |",
      "|---|---|",
      "| msg-broker.log:12096<br>05:40:33 | **first<br/>second** and `<br>` |",
    ], 0)!;
    expect(tableColumnWidths(withBr)).toEqual([20, 15]);
    const laid = layTable(withBr, 80);
    const flat = laid.rows.map((r) => r.pieces.map((p) => visibleInlineText(p.text)).join("").trimEnd());
    expect(flat).toEqual([
      "┌──────────────────────┬─────────────────┐",
      "│ Source               │ Detail          │",
      "├──────────────────────┼─────────────────┤",
      "│ msg-broker.log:12096 │ first           │",
      "│ 05:40:33             │ second and <br> │",
      "└──────────────────────┴─────────────────┘",
    ]);
    // Bold closes and re-opens cleanly across the break
    expect(laid.rows[3]!.pieces.map((p) => p.text).join("")).toContain("**first**");
    expect(laid.rows[4]!.pieces.map((p) => p.text).join("")).toContain("**second** and `<br>`");

    // Narrow plain-output transposed headers (e.g. 22 cols) flatten <br> into a space with no raw tag or embedded newline
    const narrowHeader = parseTableAt([
      "| **Log<br>Source** | **Event<br/>Time** | **Node** | **Code** |",
      "|---|---|---|---|",
      "| msg-broker.log:12096<br>05:40:33 | started | web-1 | 200 |",
    ], 0)!;
    const transposed = renderTableLines(narrowHeader, 22);
    expect(transposed.strategy).toBe("transpose");
    const rendered = transposed.lines.map((line) => visibleInlineText(lineText(line)));
    expect(rendered.join("\n")).not.toContain("<br");
    for (const row of rendered) expect(row).not.toContain("\n");
    expect(rendered.some((row) => row.includes("Log Source"))).toBe(true);
    expect(rendered.some((row) => row.includes("Event Time"))).toBe(true);
  });
});

describe("withEvenGaps", () => {
  it("a table stands on its heading, and one row apart from words", () => {
    const table = ["| x |", "|---|", "| 1 |"];
    expect(withEvenGaps(["# A", "", ...table, "b", ...table])).toEqual(["# A", ...table, "", "b", "", ...table]);
  });

  it("takes the blanks at the end of a line of words, but not behind a sign alone and not in code", () => {
    for (const sign of ["- ", "1. ", "# ", "> ", "- [ ] "]) expect(withEvenGaps([sign])).toEqual([sign]);
    expect(withEvenGaps(["one  ", "", "- two ", "```", "three  ", "```"])).toEqual(["one", "", "- two", "```", "three  ", "```"]);
  });

  it("changes nothing when it is done again, and nothing in code", () => {
    const text = "\n\n# A\n\nb\n\n\n---\n\nc\n| x | y |\n|---|---|\n| 1 | 2 |\nd\n```\n# no heading\n\n\n\n---\n```\n## B\n\n```js\n1\n```\n\n";
    const once = withEvenGaps(text.split("\n"));
    expect(once).toEqual(["# A", "b", "", "---", "c", "", "| x | y |", "|---|---|", "| 1 | 2 |", "", "d", "```", "# no heading", "", "", "", "---", "```", "", "## B", "", "```js", "1", "```"]);
    expect(withEvenGaps(once)).toEqual(once);
  });
});

describe("codeFile & codeLanguageLabel", () => {
  it("finds the file that a block of code belongs to, and takes no language for one", () => {
    expect(["js src/cart.js", 'ts title="a.ts"', "src/chat/a-b.test.ts", "js:lib/x.mjs", "ts {title=./a.ts}"].map(codeFile))
      .toEqual(["src/cart.js", "a.ts", "src/chat/a-b.test.ts", "lib/x.mjs", "./a.ts"]);
    expect(["js", "", "python3.11", "c++", "py {1-3}", "js 2.5", "text"].map(codeFile)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it("maps known fence languages to crisp labels and skips diff, plain, or Object.prototype keys", () => {
    expect(["js", "ts", "bash", "python3.11", "py {1-3}", "c++", "rust", "diff", "patch", "text", "", "__proto__", "constructor", "toString"].map(codeLanguageLabel))
      .toEqual(["JavaScript", "TypeScript", "Command", "Python", "Python", "C++", "Rust", undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });
});

describe("renderTableLines (W2-14 — natural → shrink → wrap → transpose)", () => {
  const parse = (md: readonly string[]) => parseTableAt(md, 0)!;

  it("natural: a fitting table stands in a rounded frame, one line for each row", () => {
    const t = parse(["| Name | Role |", "|------|:----:|", "| Ada  | eng  |", "| Lin  | pm   |"]);
    const { strategy, lines } = renderTableLines(t, 80);
    expect(strategy).toBe("natural");
    expect(lines.map(lineText)).toEqual([
      "╭──────┬──────╮",
      "│ Name │ Role │",
      "├──────┼──────┤",
      "│ Ada  │ eng  │",
      "│ Lin  │  pm  │",
      "╰──────┴──────╯",
    ]);
  });

  it("shrink: compact `│` separators rescue a slightly-over table without touching content", () => {
    const t = parse(["| aaaaaaaaaa | bbbbbbbbbb | cccccccccc |", "|---|---|---|"]);
    // natural = 30 + 2·3 = 36 > 33; compact = 30 + 2·1 = 32 ≤ 33
    const { strategy, lines } = renderTableLines(t, 33);
    expect(strategy).toBe("shrink");
    expect(lineText(lines[0]!)).toBe("aaaaaaaaaa│bbbbbbbbbb│cccccccccc");
    expect(lineText(lines[0]!)).not.toContain(" │ ");
    expect(lines.every((l) => [...lineText(l)].length <= 33)).toBe(true);
  });

  it("wrap: over-wide cells word-wrap inside their column; nothing is truncated", () => {
    const t = parse([
      "| k | description |",
      "|---|---|",
      "| x | one two three four five six seven eight nine ten |"
    ]);
    const { strategy, lines } = renderTableLines(t, 40);
    expect(strategy).toBe("wrap");
    expect(lines.every((l) => [...lineText(l)].length <= 40)).toBe(true);
    const all = lines.map(lineText).join("\n");
    for (const word of ["one", "five", "eight", "nine", "ten"]) expect(all).toContain(word);
    expect(lines.length).toBeGreaterThan(3); // the long cell needed more than one line
  });

  it("transpose: too many columns for any grid → key/value records with a rule between rows", () => {
    const t = parse([
      "| Name | Role | Team | Location | Started | Notes |",
      "|---|---|---|---|---|---|",
      "| Ada | eng | core | Berlin | 2021 | writes the kernels |",
      "| Lin | pm | apps | Austin | 2023 | roadmap owner |"
    ]);
    const { strategy, lines } = renderTableLines(t, 30);
    expect(strategy).toBe("transpose");
    expect(lines.every((l) => [...lineText(l)].length <= 30)).toBe(true);
    const all = lines.map(lineText);
    // key and value share a line
    expect(all.some((l) => l.includes("Name") && l.includes("Ada"))).toBe(true);
    expect(all.some((l) => l.includes("Location") && l.includes("Austin"))).toBe(true);
    // exactly one record separator between the two rows
    expect(all.filter((l) => /^─+$/.test(l))).toHaveLength(1);
    // long values wrap rather than truncate
    const joined = all.join("\n");
    expect(joined).toContain("writes");
    expect(joined).toContain("kernels");
  });

  it("transpose: a header-only table still lists its keys", () => {
    const t = parse(["| Alpha | Beta | Gamma | Delta | Epsilon | Zeta |", "|---|---|---|---|---|---|"]);
    const { strategy, lines } = renderTableLines(t, 25);
    expect(strategy).toBe("transpose");
    expect(lines.map(lineText).join("\n")).toContain("Alpha");
  });

  it("keeps a bold word whole and bold when the cells beside it wrap", () => {
    const { strategy, lines } = renderTableLines(parse(RUNNING_PLAN), 108);
    expect(strategy).toBe("wrap");
    const days = lines.map((line) => (line.segments[1]?.text ?? "").trimEnd()).filter((day) => day.startsWith("*"));
    expect(days).toEqual(["**Monday**", "**Tuesday**", "**Wednesday**", "**Thursday**", "**Friday**", "**Saturday**", "**Sunday**"]);
    for (const line of lines) {
      const text = visibleInlineText(lineText(line));
      expect(text).not.toContain("*");
      expect(terminalDisplayWidth(text)).toBeLessThanOrEqual(108);
    }
  });

  it("closes bold, italic and code at the end of a line and opens them again in the next", () => {
    const cells = ["**Strength or cross-training:** 30 minutes", "*slow and easy the whole way*", "`npm run build --workspace app`", "**run `npm run build --workspace app` here**", "*first `npm install` and then build*"];
    for (const cell of cells) {
      for (const width of [22, 26, 34]) {
        const { lines } = renderTableLines(parse(["| k | what |", "|---|---|", `| x | ${cell} |`]), width);
        const pieces = lines.slice(2).map((line) => visibleInlineText(line.segments[2]!.text).trimEnd());
        expect({ width, text: pieces.join(" ") }).toEqual({ width, text: visibleInlineText(cell) });
      }
    }
  });

  it("transpose: a clipped key and a wrapped value keep their style", () => {
    const names = ["**Location of the office**", "**Role**", "**Team**", "**Started**", "**Notes**"];
    const t = parse([`| ${names.join(" | ")} |`, "|---|---|---|---|---|", "| **Berlin and also Hamburg** | eng | core | 2021 | *writes the kernels* |"]);
    const { strategy, lines } = renderTableLines(t, 22);
    expect(strategy).toBe("transpose");
    for (const line of lines) expect(visibleInlineText(line.segments.map((s) => s.text).join(""))).not.toContain("*");
    expect(lines[0]!.segments[0]!.text).toMatch(/^\*\*Location of…?.*\*\*$/u);
  });

  it("clamps degenerate widths instead of throwing", () => {
    const t = parse(["| a | b |", "|---|---|", "| 1 | 2 |"]);
    expect(() => renderTableLines(t, 0)).not.toThrow();
    expect(renderTableLines(t, 0).lines.length).toBeGreaterThan(0);
  });
});

describe("tintCodeLine", () => {
  it("tints keywords, strings and numbers", () => {
    const spans = tintCodeLine('const x = "hi" + 42');
    const kind = (t: string) => spans.find((s) => s.text === t)?.kind;
    expect(kind("const")).toBe("keyword");
    expect(kind('"hi"')).toBe("string");
    expect(kind("42")).toBe("number");
  });
  it("treats // and # lines as comments", () => {
    expect(tintCodeLine("  // a note")).toEqual([{ text: "  // a note", kind: "comment" }]);
    expect(tintCodeLine("# shell comment")[0]!.kind).toBe("comment");
  });
  it("non-keyword identifiers stay plain", () => {
    expect(tintCodeLine("foo")[0]).toEqual({ text: "foo", kind: "plain" });
  });
  it("reconstructs the original line from spans", () => {
    const line = 'return fn(a, "b", 3) // ok';
    // (comment-leading only triggers when the line STARTS with the marker; here it's mid-line)
    expect(tintCodeLine(line).map((s) => s.text).join("")).toBe(line);
  });
});

describe("diffLineKind", () => {
  it("classifies headers before +/- so +++/--- are not add/del", () => {
    expect(diffLineKind("+++ b/src/app.ts")).toBe("header");
    expect(diffLineKind("--- a/src/app.ts")).toBe("header");
  });
  it("classifies hunks, meta, add, del, context", () => {
    expect(diffLineKind("@@ -1,3 +1,4 @@")).toBe("hunk");
    expect(diffLineKind("diff --git a/x b/x")).toBe("meta");
    expect(diffLineKind("index 0000..1111")).toBe("meta");
    expect(diffLineKind("+const x = 1")).toBe("add");
    expect(diffLineKind("-const x = 2")).toBe("del");
    expect(diffLineKind(" unchanged line")).toBe("context");
  });
});

describe("annotateDiffLines (ST9b gutter line numbers)", () => {
  it("tracks old/new numbers across a hunk header", () => {
    const lines = [
      "@@ -10,3 +10,4 @@",
      " ctx",      // context: old10 new10
      "-gone",     // del: old11
      "+added1",   // add: new11
      "+added2",   // add: new12
      " ctx2"      // context: old12 new13
    ];
    const a = annotateDiffLines(lines);
    expect(a[0]).toMatchObject({ kind: "hunk" });
    expect(a[1]).toMatchObject({ kind: "context", oldNo: 10, newNo: 10 });
    expect(a[2]).toMatchObject({ kind: "del", oldNo: 11 });
    expect(a[2]!.newNo).toBeUndefined();
    expect(a[3]).toMatchObject({ kind: "add", newNo: 11 });
    expect(a[4]).toMatchObject({ kind: "add", newNo: 12 });
    expect(a[5]).toMatchObject({ kind: "context", oldNo: 12, newNo: 13 });
  });
  it("gives no numbers where no hunk header says them: a false one is worse than none", () => {
    const numbers = (lines: string[]) => annotateDiffLines(lines).map(({ oldNo, newNo }) => [oldNo, newNo]);
    const none = [undefined, undefined];
    expect(numbers([" <h1>Shop</h1>", "+<p>new</p>", "-old"])).toEqual([none, none, none]);
    expect(numbers(["@@ total @@", "+a"])).toEqual([none, none]);
    // The numbers of one file do not go on in the next one.
    expect(numbers(["@@ -3 +3 @@", "-a", "+b", "--- a/x", "+++ b/x", "+c"])).toEqual([none, [3, undefined], [undefined, 3], none, none, none]);
  });
  it("headers carry no line numbers", () => {
    const a = annotateDiffLines(["--- a/x", "+++ b/x"]);
    expect(a[0]!.oldNo).toBeUndefined();
    expect(a[1]!.newNo).toBeUndefined();
  });
});

describe("prepareToolDiff (ST12 — clean card body: drop meta, keep gutters, truncate)", () => {
  const gitDiff = [
    "diff --git a/foo.ts b/foo.ts",
    "index 111..222 100644",
    "--- a/foo.ts",
    "+++ b/foo.ts",
    "@@ -1,3 +1,3 @@",
    " keep",
    "-old line",
    "+new line",
    " tail"
  ].join("\n");

  it("drops file-header + git-meta rows, keeps hunk + ± + context", () => {
    const { rows } = prepareToolDiff(gitDiff, 100);
    expect(rows.map((r) => r.kind)).toEqual(["hunk", "context", "del", "add", "context"]);
    // none of the dropped noise survives
    expect(rows.some((r) => r.text.startsWith("diff --git") || r.text.startsWith("index ") || r.text.startsWith("---") || r.text.startsWith("+++"))).toBe(false);
  });

  it("keeps the old/new line-number gutters from annotation", () => {
    const { rows, gutterWidth } = prepareToolDiff(gitDiff, 100);
    expect(gutterWidth).toBeGreaterThanOrEqual(2);
    const del = rows.find((r) => r.kind === "del")!;
    const add = rows.find((r) => r.kind === "add")!;
    expect(del.oldNo).toBe(2);
    expect(add.newNo).toBe(2);
  });

  it("truncates to the content-line budget and reports the omitted count", () => {
    const { rows, omitted } = prepareToolDiff(gitDiff, 3);
    expect(rows).toHaveLength(3);
    expect(omitted).toBe(2); // 5 display rows total − 3 shown
  });

  it("no truncation when within budget", () => {
    expect(prepareToolDiff(gitDiff, 100).omitted).toBe(0);
  });

  it("S5 — emits a `file` separator at each boundary in a MULTI-file diff, but not in a single-file one", () => {
    const multiFileDiff = [
      "diff --git a/foo.ts b/foo.ts", "index 1..2 100644", "--- a/foo.ts", "+++ b/foo.ts",
      "@@ -1,2 +1,2 @@", " keep", "-old", "+new",
      "diff --git a/bar.ts b/bar.ts", "index 3..4 100644", "--- a/bar.ts", "+++ b/bar.ts",
      "@@ -1,1 +1,1 @@", "-gone", "+added"
    ].join("\n");
    const { rows } = prepareToolDiff(multiFileDiff, 100);
    expect(rows.filter((r) => r.kind === "file").map((r) => r.text)).toEqual(["foo.ts", "bar.ts"]);
    expect(prepareToolDiff(gitDiff, 100).rows.some((r) => r.kind === "file")).toBe(false); // single file → no separator
  });

  it("diffHeaderPath strips a/ b/ + a tab-timestamp; /dev/null → undefined (S5)", () => {
    expect(diffHeaderPath("+++ b/src/foo.ts")).toBe("src/foo.ts");
    expect(diffHeaderPath("--- a/src/foo.ts\t2024-01-01 00:00")).toBe("src/foo.ts");
    expect(diffHeaderPath("+++ /dev/null")).toBeUndefined();
  });

  it("UI-G3: collapses long hunks but keeps EVERY hunk header visible (not just the first)", () => {
    const multi = [
      "--- a/f.ts", "+++ b/f.ts",
      "@@ -1,5 +1,5 @@", " a1", "-a2", "+A2", " a3", " a4",            // hunk 1 (long)
      "@@ -50,3 +50,3 @@", " b1", "-b2", "+B2",                         // hunk 2
      "@@ -90,3 +90,3 @@", " c1", "-c2", "+C2"                          // hunk 3
    ].join("\n");
    const { rows, omitted } = prepareToolDiff(multi, 9);
    const hunks = rows.filter((r) => r.kind === "hunk");
    expect(hunks).toHaveLength(3); // all three hunk headers survive the collapse (not just the first)
    // each hunk shows at least its first content line (none is fully hidden), and the rest roll into `omitted`
    expect(rows.some((r) => r.text.includes("a1"))).toBe(true);
    expect(rows.some((r) => r.text.includes("b1"))).toBe(true);
    expect(rows.some((r) => r.text.includes("c1"))).toBe(true);
    expect(omitted).toBeGreaterThan(0);
  });

  it("UI-G3: NEVER exceeds maxRows even when hunks outnumber the budget (no scrollback flood)", () => {
    // 30 hunks, budget 8 — the old algo emitted 60 rows (1 header + 1 content each). Must now cap at ≤ 8.
    const lines: string[] = ["--- a/f.ts", "+++ b/f.ts"];
    for (let i = 0; i < 30; i += 1) { lines.push(`@@ -${i * 10 + 1},2 +${i * 10 + 1},2 @@`, ` ctx${i}`, `-old${i}`, `+new${i}`); }
    const { rows, omitted } = prepareToolDiff(lines.join("\n"), 8);
    expect(rows.length).toBeLessThanOrEqual(8);
    expect(omitted).toBeGreaterThan(0); // the rest is reported, not dropped silently
  });
});

/**
 * F28 follow-up — the edit card body (and a ```diff fence) took ANY `---` / `+++` line for a file header, the
 * rule summarizeDiff already dropped. An edit_file that removed a `-- comment` line lost that row from the
 * card and the old-side gutter drifted; one that added `++i;` lost the row and grew a phantom file separator.
 * Built from core's real unifiedDiff: the evidence.diff edit_file and file_write actually emit.
 */
describe("prepareToolDiff / annotateDiffLines — a header is the adjacent `--- old` / `+++ new` pair (F28)", () => {
  it("a removed `-- comment` line is a deletion row, and the gutter below it stays right", () => {
    const diff = unifiedDiff("q.sql", "-- header comment\nselect 1;\nselect 2;\n", "select 1;\nselect 2;\nselect 3;\n");
    expect(diff.split("\n")).toContain("--- header comment");
    const { rows } = prepareToolDiff(diff, 100);
    expect(rows.map((r) => [r.kind, r.text, r.oldNo, r.newNo])).toEqual([
      ["hunk", "@@ -1,3 +1,3 @@", undefined, undefined],
      ["del", "--- header comment", 1, undefined],
      ["context", " select 1;", 2, 1],
      ["context", " select 2;", 3, 2],
      ["add", "+select 3;", undefined, 3]
    ]);
    expect(summarizeDiff(diff).files).toEqual([{ path: "q.sql", state: "edited", added: 1, removed: 1 }]);
  });

  it("an added `++i;` line is an addition row, not a second file", () => {
    const diff = unifiedDiff("loop.c", "int i = 0;\n", "int i = 0;\n++i;\n");
    expect(diff.split("\n")).toContain("+++i;");
    const { rows } = prepareToolDiff(diff, 100);
    expect(rows.some((r) => r.kind === "file")).toBe(false);
    expect(rows.find((r) => r.text === "+++i;")).toMatchObject({ kind: "add", newNo: 2 });
  });

  it("a ```diff fence body follows the same rule", () => {
    const a = annotateDiffLines(["--- a/q.sql", "+++ b/q.sql", "@@ -1,2 +1,1 @@", "--- gone", " kept"]);
    expect(a.map((l) => l.kind)).toEqual(["header", "header", "hunk", "del", "context"]);
    expect(a[4]).toMatchObject({ oldNo: 2, newNo: 1 });
  });
});

describe("looksLikeDiff (ST9c)", () => {
  it("true for a unified diff (hunk + file header)", () => {
    expect(looksLikeDiff("--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n+b")).toBe(true);
  });
  it("false for plain text or a hunk without a file header", () => {
    expect(looksLikeDiff("just some\noutput text")).toBe(false);
    expect(looksLikeDiff("@@ not really")).toBe(false);
    expect(looksLikeDiff("")).toBe(false);
  });
});

describe("summarizeDiff (ST10/ST11 — file states + counts, mined from Codex/Hermes)", () => {
  it("a plain unified single-file edit → Edited with +/- counts", () => {
    const d = "--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,2 +1,2 @@\n ctx\n-old line\n+new line\n+extra";
    const s = summarizeDiff(d);
    expect(s.files).toHaveLength(1);
    expect(s.files[0]).toMatchObject({ path: "src/x.ts", state: "edited", added: 2, removed: 1 });
    expect(s.totalAdded).toBe(2);
    expect(s.totalRemoved).toBe(1);
  });

  it("a git-style new file → Added (path from +++; /dev/null source ignored)", () => {
    const d = "diff --git a/n.ts b/n.ts\nnew file mode 100644\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1,2 @@\n+a\n+b";
    expect(summarizeDiff(d).files[0]).toMatchObject({ path: "n.ts", state: "added", added: 2, removed: 0 });
  });

  it("a git-style deleted file → Deleted (+++ /dev/null)", () => {
    const d = "diff --git a/old.ts b/old.ts\ndeleted file mode 100644\n--- a/old.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone";
    expect(summarizeDiff(d).files[0]).toMatchObject({ path: "old.ts", state: "deleted", added: 0, removed: 1 });
  });

  it("a rename → Renamed with oldPath → path (ST11)", () => {
    const d = "diff --git a/old.ts b/new.ts\nsimilarity index 95%\nrename from old.ts\nrename to new.ts\n@@ -1 +1 @@\n-x\n+y";
    expect(summarizeDiff(d).files[0]).toMatchObject({ state: "renamed", oldPath: "old.ts", path: "new.ts", added: 1, removed: 1 });
  });

  it("a multi-file diff sums totals and lists each file", () => {
    const d = [
      "diff --git a/one.ts b/one.ts", "--- a/one.ts", "+++ b/one.ts", "@@ -1 +1 @@", "-a", "+b",
      "diff --git a/two.ts b/two.ts", "new file mode 100644", "--- /dev/null", "+++ b/two.ts", "@@ -0,0 +1,3 @@", "+x", "+y", "+z"
    ].join("\n");
    const s = summarizeDiff(d);
    expect(s.files.map((f) => f.path)).toEqual(["one.ts", "two.ts"]);
    expect(s.files.map((f) => f.state)).toEqual(["edited", "added"]);
    expect(s.totalAdded).toBe(4);
    expect(s.totalRemoved).toBe(1);
  });

  it("never throws on junk and excludes +++/--- headers from counts", () => {
    expect(summarizeDiff("not a diff").files).toEqual([]);
    const d = "--- a/x\n+++ b/x\n@@ -1 +1 @@\n+only one add";
    expect(summarizeDiff(d).files[0]).toMatchObject({ added: 1, removed: 0 });
  });

  it("F28: a `--- …` separator line is never a file header (only the `--- old` / `+++ new` pair is)", () => {
    // Measured: `npm test && printf '\n--- final diff ---\n' && git diff HEAD` summarized as
    // "3 files changed · • Edited final diff --- +0 −0 · • Edited calc.js · • Edited calc.test.js".
    const d = [
      "> calc@1.0.0 test", "ℹ pass 1", "", "--- final diff ---",
      "diff --git a/calc.js b/calc.js", "index 3f1c2ab..8e2d9f0 100644", "--- a/calc.js", "+++ b/calc.js",
      "@@ -1,3 +1,3 @@", " function add(a, b) {", "-  return a - b;", "+  return a + b;", " }",
      "diff --git a/calc.test.js b/calc.test.js", "--- a/calc.test.js", "+++ b/calc.test.js",
      "@@ -6,0 +6,4 @@", "+test('neg', () => {", "+  assert.equal(add(5, -3), 2);", "+});", "+"
    ].join("\n");
    const s = summarizeDiff(d);
    expect(s.files.map((f) => f.path)).toEqual(["calc.js", "calc.test.js"]);
    expect(s.totalAdded).toBe(5);
    expect(s.totalRemoved).toBe(1);
  });

  it("F28: a removed `-- comment` line (a lone `--- …` in a hunk) counts as a removal, not a new file", () => {
    const d = "--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,1 @@\n--- drop me\n select 1;";
    const s = summarizeDiff(d);
    expect(s.files).toHaveLength(1);
    expect(s.files[0]).toMatchObject({ path: "q.sql", state: "edited", added: 0, removed: 1 });
  });

  it("diffFileStateLabel gives a verb per state", () => {
    expect(diffFileStateLabel("added").verb).toBe("Added");
    expect(diffFileStateLabel("deleted").verb).toBe("Deleted");
    expect(diffFileStateLabel("renamed").verb).toBe("Renamed");
    expect(diffFileStateLabel("edited").verb).toBe("Edited");
  });
});

describe("parseListItem (W1-14 — task lists + nesting)", () => {
  it("parses bullets with the indent in columns (tabs = 2)", () => {
    expect(parseListItem("- item")).toEqual({ kind: "bullet", indent: 0, marker: "• ", text: "item" });
    expect(parseListItem("  * nested")).toMatchObject({ kind: "bullet", indent: 2, text: "nested" });
    expect(parseListItem("\t+ tabbed")).toMatchObject({ kind: "bullet", indent: 2, text: "tabbed" });
  });

  it("parses numbered items keeping the ordinal in the marker", () => {
    expect(parseListItem("2) second")).toMatchObject({ kind: "numbered", marker: "2. ", text: "second" });
    expect(parseListItem("10. tenth")).toMatchObject({ kind: "numbered", marker: "10. ", text: "tenth" });
  });

  it("parses task items: [x]/[X] → ☑ checked, [ ] → ☐ unchecked", () => {
    expect(parseListItem("- [x] done")).toEqual({ kind: "task", indent: 0, marker: "☑ ", checked: true, text: "done" });
    expect(parseListItem("- [X] DONE")).toMatchObject({ kind: "task", checked: true });
    expect(parseListItem("- [ ] todo")).toEqual({ kind: "task", indent: 0, marker: "☐ ", checked: false, text: "todo" });
    expect(parseListItem("  - [ ] nested todo")).toMatchObject({ kind: "task", indent: 2, text: "nested todo" });
  });

  it("returns null for non-list lines (including bare ---)", () => {
    expect(parseListItem("plain text")).toBeNull();
    expect(parseListItem("-not a list")).toBeNull();
    expect(parseListItem("---")).toBeNull();
  });
});

describe("isThematicBreak (W1-14 — hairline rules)", () => {
  it("accepts ---, ***, ___, longer runs, and spaced variants", () => {
    expect(isThematicBreak("---")).toBe(true);
    expect(isThematicBreak("----------")).toBe(true);
    expect(isThematicBreak("***")).toBe(true);
    expect(isThematicBreak("___")).toBe(true);
    expect(isThematicBreak(" - - -")).toBe(true);
  });

  it("rejects short runs, mixed markers, and trailing text", () => {
    expect(isThematicBreak("--")).toBe(false);
    expect(isThematicBreak("-*-")).toBe(false);
    expect(isThematicBreak("--- not a rule")).toBe(false);
    expect(isThematicBreak("plain")).toBe(false);
  });
});

describe("sanitizeLinkUrl + osc8Link (W1-14 — OSC-8 hyperlinks)", () => {
  it("admits http/https (any case) and rejects every other scheme", () => {
    expect(sanitizeLinkUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(sanitizeLinkUrl("http://x.dev")).toBe("http://x.dev");
    expect(sanitizeLinkUrl("HTTPS://X.DEV")).toBe("HTTPS://X.DEV");
    expect(sanitizeLinkUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeLinkUrl("file:///etc/passwd")).toBeNull();
    expect(sanitizeLinkUrl("mailto:a@b.c")).toBeNull();
    expect(sanitizeLinkUrl("//no-scheme.dev")).toBeNull();
    expect(sanitizeLinkUrl("https://")).toBeNull(); // scheme with no host
    expect(sanitizeLinkUrl("")).toBeNull();
  });

  it("strips control characters so nothing can terminate or escape the OSC sequence", () => {
    expect(sanitizeLinkUrl("https://x.dev/\u0007a")).toBe("https://x.dev/a"); // BEL would close the sequence
    expect(sanitizeLinkUrl("https://x.dev/\u001B\u009Cb")).toBe("https://x.dev/b"); // ESC + C1 ST
    expect(sanitizeLinkUrl("\u001B[31mhttps://x.dev")).toBeNull(); // stripping ESC leaves a non-http prefix
  });

  it("percent-encodes spaces and refuses over-long URLs", () => {
    expect(sanitizeLinkUrl("https://x.dev/a b")).toBe("https://x.dev/a%20b");
    expect(sanitizeLinkUrl(` https://x.dev/c `)).toBe("https://x.dev/c"); // outer whitespace trimmed, not encoded
    expect(sanitizeLinkUrl(`https://x.dev/${"a".repeat(3000)}`)).toBeNull();
  });

  it("osc8Link wraps the label in BEL-terminated open/close sequences", () => {
    expect(osc8Link("docs", "https://x.dev", { TERM: "xterm-256color" })).toBe("\u001B]8;;https://x.dev\u0007docs\u001B]8;;\u0007");
  });
});

describe("markdown blocks: diff gutters, nested quotes, indented fences, links, wrap", () => {
  it("leaves the gutter blank on diff rows before any @@ hunk instead of numbering them 0", () => {
    const a = annotateDiffLines(["- old", "+ new", " same"]);
    expect(a.map((r) => [r.oldNo, r.newNo])).toEqual([[undefined, undefined], [undefined, undefined], [undefined, undefined]]);
  });

  it("does not number the empty string after a diff's final newline as a context row", () => {
    const { rows } = prepareToolDiff("@@ -1,2 +1,2 @@\n a\n-b\n+c\n", 100);
    expect(rows.map((r) => r.text)).toEqual(["@@ -1,2 +1,2 @@", " a", "-b", "+c"]);
    // An empty line inside the hunk is still a context row.
    expect(prepareToolDiff("@@ -1,3 +1,3 @@\n a\n\n-b\n+c", 100).rows).toHaveLength(5);
  });

  it("reads every level of a nested blockquote", () => {
    expect(parseQuote("> > nested")).toEqual({ depth: 2, text: "nested" });
    expect(parseQuote(">>> deep")).toEqual({ depth: 3, text: "deep" });
    expect(parseQuote("> one")).toEqual({ depth: 1, text: "one" });
    expect(parseQuote("plain")).toBeNull();
  });

  it("records a fence opener's indent and strips up to that much from body lines", () => {
    expect(parseFenceOpen("  ```ts")?.indent).toBe(2);
    expect(parseFenceOpen("```")?.indent).toBe(0);
    expect(stripFenceIndent("    code", 2)).toBe("  code");
    expect(stripFenceIndent(" x", 2)).toBe("x");
    expect(stripFenceIndent("x", 2)).toBe("x");
  });

  it("turns OSC-8 links off on a dumb terminal", () => {
    expect(supportsHyperlinks({ TERM: "dumb" })).toBe(false);
    expect(supportsHyperlinks({ TERM: "xterm-256color" })).toBe(true);
    expect(supportsHyperlinks({})).toBe(true);
    expect(osc8Link("docs", "https://x.dev", { TERM: "dumb" })).toBe("docs");
  });
});

describe("layTable — semantic column priority (Compact / TokenHeavy / Narrative)", () => {
  it("shrinks TokenHeavy columns before Narrative and Compact columns under tight widths", () => {
    const tbl = parseTableAt([
      "| Status | Artifact | Summary |",
      "|---|---|---|",
      "| OK | packages/cli/src/chat/tui/components/surface/AnswerParts.tsx | Explains how fenced code blocks stay readable with syntax highlighting |",
      "| OK | packages/cli/src/chat/tui/components/surface/YouBlock.tsx | Explains how user cards stay distinct from assistant turns |",
    ], 0)!;
    const laid = layTable(tbl, 108);
    expect(laid.cells).toBeDefined();
    expect(laid.rows[0]!.pieces.map((p) => p.text).join("")).toMatch(/^┌─+┬─+┬─+┐$/u);
    expect(laid.rows.at(-1)!.pieces.map((p) => p.text).join("")).toMatch(/^└─+┴─+┴─+┘$/u);
    expect(laid.rows.some((r) => r.pieces.map((p) => p.text).join("").includes(" OK "))).toBe(true);
  });
});
