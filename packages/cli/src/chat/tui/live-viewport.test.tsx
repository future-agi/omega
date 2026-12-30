import { insideMargins } from "./page.js";
import { describe, expect, it, vi } from "vitest";
import { Box, Text, renderToString } from "ink";
import { codeAir, Markdown } from "./components/Markdown.js";
import { StreamingAssistant } from "./components/StreamingAssistant.js";
import { defaultTuiTheme, plainTuiTheme, type TuiTheme } from "./theme.js";
import {
  MIN_LIVE_BLOCK_ROWS,
  estimateMarkdownRows,
  fitLiveBody,
  foldCode,
  fullRows,
  liveBlockRowBudget,
  liveRegionRowLimit,
  planLiveBlock,
  tailWrappedRows,
  textRowCount,
  wrapTextRows
} from "./live-viewport.js";

const wraps = vi.hoisted(() => ({ count: 0 }));
vi.mock("wrap-ansi", async (importOriginal) => {
  const { default: wrapAnsi } = await importOriginal<typeof import("wrap-ansi")>();
  return { default: (...args: Parameters<typeof wrapAnsi>) => ((wraps.count += 1), wrapAnsi(...args)) };
});

/** What Ink actually paints, as in StreamingAssistant. */
function paintedRows(text: string, columns: number, theme: TuiTheme = plainTuiTheme): number {
  const frame = renderToString(
    <Box flexDirection="column"><Markdown theme={theme} text={text} columns={columns} /></Box>,
    { columns }
  );
  return frame.split("\n").length;
}

function paintedTextRows(text: string, width: number): number {
  return renderToString(<Text wrap="wrap">{text}</Text>, { columns: width }).split("\n").length;
}

const CORPUS: readonly string[] = [
  "Here is code:\n\n```js\n" + Array.from({ length: 12 }, (_, i) => `const v${i} = ${i} * 2; // ${"x".repeat(i * 7)}`).join("\n") + "\n```\nDone.",
  "A paragraph that is long enough to wrap more than once at narrow widths, with **bold**, `code`, *italic* and a [link](https://example.com/some/long/path) inside it.",
  "# A heading that also runs long enough that it has to wrap onto another row at forty columns\n\nbody",
  "> a quoted remark that keeps going and going so that the quote bar has to wrap it across rows\n> second quote line",
  "- first bullet item with enough words to wrap around at the narrow width we test\n  - nested bullet also long enough to wrap when the terminal is narrow\n1. numbered item\n- [x] done task that is long enough to wrap at forty columns for sure\n- [ ] open task",
  "| name | value | notes |\n|---|---|---|\n" + Array.from({ length: 6 }, (_, i) => `| row${i} | ${i * i} | ${"note ".repeat(i + 1)}|`).join("\n"),
  "| Day | Workout |\n|---|---|\n| **Wednesday** | **Intervals:** 5-minute warm-up, then 6 × 1 minute brisk running / 2 minutes `easy walking or jogging`, followed by a *slow and easy cool-down* and **`npm run stretch -- --slow` once** |\n| **Thursday** | **Rest or gentle recovery, a longer bold part that goes on in the next line:** 20–30-minute walk |",
  "Calculate it by:\n\n\\[\n\\text{Mean}=\\frac{\\text{sum of all values that were measured in the week}}{\\text{number of values}}\n\\]\n\n- the dataset \\(2, 4, 6, 8\\) has the mean **\\(5\\)** and \\(\\sigma^2=5\\)\n\n| what | formula |\n|---|---|\n| variance of a whole population | \\(\\sigma^2=\\frac{1}{n}\\sum_{i=1}^{n}(x_i-\\mu)^2\\) |",
  "2*3*4 = 24 and 10 * 5 * 2 = 100, **bold 2**, 2**3**2 and *so on* with w*h*d, long enough to wrap at a narrow width of the screen",
  "Line one\n\n---\n\nLine after a rule\n\n$$\nE = mc^2\n$$\n\nInline math $a^2 + b^2$ in prose.",
  "averyveryverylongtokenwithoutanyspacesthatmustbehardwrappedbyinkbecauseitisfarwiderthantheterminal ok",
  "```\n\n```\nstray empty fence above\n\n```diff\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n```",
  '{\n  "json": true,\n  "list": [1, 2, 3]\n}',
  "wide glyphs: 日本語のテキストが折り返されるかどうかを確認するための長い文章です。さらに続きます。",
  "exact fit edge " + "x".repeat(60) + " y " + "z".repeat(15),
  `![chart](./charts/${"quarter/".repeat(30)}total.png)`,
  `Before ![a ${"long ".repeat(60)}description](a.png) after, with enough words behind the picture to wrap again at the narrow width.`,
  `# ![logo](logo.png) Title\n> quoted ![q](${"q".repeat(200)}.png)\n- item ![i](${"i".repeat(200)}.png)\n  - [x] ![t](${"t".repeat(200)}.png) done`,
  `![inline](data:image/png;base64,${"QUJD".repeat(500)})\n\n![cut](data:image/png;base64,${"QUJD".repeat(500)}`,
  `| plot | notes |\n|---|---|\n| ![p](data:image/png;base64,${"QUJD".repeat(500)}) | ${"note ".repeat(20)}|\n| ![p](${"deep/".repeat(60)}p.png) | short |`,
  "[![build](https://example.com/build.svg)](https://example.com/ci) `![not](a-picture.png)`",
  "emoji 🚀 ✅ and joined 👩‍💻 marks e\u0301 ไทย wrap too: " + "🚀 ".repeat(45),
  // Code lines wrap in the box: wide characters, tabs, one long word, an empty line.
  "```ts\nconst label = \"地域ごとの請求書の合計を通貨と丸め方を指定して計算する\"; // 日本語のコメントも折り返される\n\n\tif (ready) return await computeInvoiceTotal(customer, orders, { currency, rounding });\n" + "全角".repeat(60) + "\n" + "x".repeat(230) + "\nlog(\"🚀 ✅ 👩‍💻 e\u0301\", \"" + "🚀".repeat(50) + "\");\n```\nDone.",
  // A long line of a change goes on beside its numbers; a box-drawing diagram keeps one row a line, however long.
  "```diff\n@@ -1 +1 @@\n-" + "old ".repeat(70) + "\n+" + "新しい ".repeat(50) + "\n```",
  "```\n┌" + "─".repeat(230) + "┐\n" + "a line of the diagram with 全角 text ".repeat(8) + "\n```",
  "```ts src/a.ts\nconst a = 1;\n```\n\n## A table on its heading\n\n| a | b |\n|---|---|\n| 1 | 2 |",
  "| Log | Event |\n|---|---|\n| msg-broker.log:12096<br>05:40:33 | **start<br/>done** |",
  // Only a line of the opening mark, as long and with nothing after it, closes a block.
  "````md\n```js\nconst inner = 1;\n```\n````\nafter\n\n~~~\n```\n~~~\nend",
  "```a``` is code in a sentence\n\nnext"
];

const INLINE_CORPUS: readonly string[] = [
  "~~gone~~ and \\*kept\\* and 2 * 3 * 4 with ***both*** and a [ref][r1] that resolves to a long address\n\n[r1]: https://example.com/a/rather/long/path\n[Note]: important",
  "| Name | Notes |\n|---|---|\n| **TypeScript** | a **very important** note about `Retry-After` things that wrap around and around |\n| **日本語テスト** | ~~old~~ new |"
];

/** Long code lines with wide characters: `count` of them, each on several rows of a narrow terminal. */
const longCode = (count: number): string[] => Array.from({ length: count }, (_, i) =>
  `  const total${i} = await computeInvoiceTotal(customer, orders.filter((o) => o.region === "地域-${i}"), { currency: "EUR", rounding: "half-even" });`);

describe("live-viewport: row estimates match what Ink paints", () => {
  // Between the margins there are never more columns than these.
  for (const columns of [20, 40, 60, 72, 80, 100, insideMargins(200)]) {
    it(`markdown bodies at ${columns} columns, with and without surfaces`, () => {
      for (const text of CORPUS) {
        for (const theme of [plainTuiTheme, defaultTuiTheme]) {
          const air = codeAir(theme, 40);
          expect({ text: text.slice(0, 40), air, rows: estimateMarkdownRows(text, columns, columns, air) })
            .toEqual({ text: text.slice(0, 40), air, rows: paintedRows(text, columns, theme) });
        }
      }
    });
  }

  it("inline markdown bodies (strike, escapes, reference links, wrapped styled tables)", () => {
    for (const columns of [40, 60, 80, 100, 120]) {
      for (const text of INLINE_CORPUS) {
        expect({ columns, text: text.slice(0, 40), rows: estimateMarkdownRows(text, columns, columns) })
          .toEqual({ columns, text: text.slice(0, 40), rows: paintedRows(text, columns) });
      }
    }
  });

  it("a body cut in a window wider than the lines of an answer takes the rows that were counted", () => {
    const columns = insideMargins(200);
    const words = "words that go on over the edge of the row ".repeat(8);
    for (const body of [`\`\`\`js\n${longCode(12).join("\n")}\n\`\`\``, `| a | b |\n|---|---|\n${`| ${words}| ${words}|\n`.repeat(9)}`, `${words}\n`.repeat(9)]) {
      const fit = fitLiveBody({ stable: body, air: codeAir(defaultTuiTheme, 40), width: columns, columns, maxRows: 14 });
      expect(fit.hiddenLines).toBeGreaterThan(0);
      expect(fit.rows).toBeLessThanOrEqual(13);
      expect({ body: body.slice(0, 20), rows: fit.rows }).toEqual({ body: body.slice(0, 20), rows: paintedRows(fit.stable, columns, defaultTuiTheme) + fit.tailRows.length });
    }
  });

  it("wrapped text rows mirror Ink's word wrap (a plain ceil under-counts)", () => {
    const text = `${"a".repeat(41)} ${"b".repeat(41)} ${"c".repeat(39)}`;
    expect(Math.ceil(text.length / 80)).toBe(2);
    expect(textRowCount(text, 80)).toBe(3);
    expect(textRowCount(text, 80)).toBe(paintedTextRows(text, 80));
    for (const width of [7, 13, 20, 33]) {
      for (const sample of ["", "short", "two  spaces  here and there", `x${"y".repeat(50)} z`, "a b c d e f g h i j k l m n o p", "trailing space " ]) {
        expect(textRowCount(sample, width)).toBe(paintedTextRows(sample === "" ? " " : sample, width));
      }
    }
  });

  it("a live body with a very long picture path keeps its text, and the picture is one row", () => {
    const stable = `Intro.\n![chart](data:image/png;base64,${"QUJD".repeat(2000)})`;
    const fit = fitLiveBody({ stable, width: 38, columns: 40, maxRows: 5 });
    expect(fit).toMatchObject({ stable, hiddenLines: 0, rows: 2 });
  });

  it("wraps mixed scripts, emoji and marks where Ink does", () => {
    const words = ["plain", "words", "", "日本語の文章", "한국어", "Привет", "“quoted”", "—", "🚀", "✅✅", "👩‍💻", "👍🏽", "🇫🇷🇯🇵", "e\u0301te\u0301", "ไทยน้ำ", "हिन्दी", "ｶﾅ", "①②", "┌──┐", "x".repeat(45), "全".repeat(30), "🚀".repeat(25), "👩‍💻".repeat(12), "\t", "a\u200bb", "\u1112\u1161\u11ab"];
    let seed = 7;
    const pick = (): string => words[(seed = (seed * 1103515245 + 12345) % 2147483648) % words.length] ?? "";
    for (let sample = 0; sample < 100; sample += 1) {
      const text = `a${Array.from({ length: 12 }, pick).join(" ")}z`;
      const width = 12 + (sample % 60);
      expect({ text, width, rows: textRowCount(text, width) }).toEqual({ text, width, rows: paintedTextRows(text, width) });
    }
  }, 60_000);

  it("a tail of wrapped rows re-wraps to exactly those rows", () => {
    const text = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
    const tail = tailWrappedRows(text, 30, 3, "▍");
    expect(tail.hiddenRows).toBeGreaterThan(0);
    expect(wrapTextRows(`${tail.text}▍`, 30)).toHaveLength(3);
    expect(tail.text.endsWith("word79")).toBe(true);
  });
});

describe("live-viewport: fitting the body", () => {
  const code = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`);

  it("returns the body untouched when it fits", () => {
    const fit = fitLiveBody({ stable: "a\nb\n```js\nx", width: 80, columns: 80, maxRows: 10 });
    expect(fit).toEqual({ stable: "a\nb\n```js\nx", tailRows: [], hiddenLines: 0, rows: 4 });
  });

  it("gives an open block of code its last lines on the surface, and hides the rest behind one note row", () => {
    const fit = fitLiveBody({ stable: `Here is code:\n\n\`\`\`js\n${code.join("\n")}`, width: 80, columns: 80, maxRows: 10 });
    expect(fit.stable.split("\n")).toEqual(["```js", ...code.slice(-9)]);
    expect(fit.rows).toBe(9);
    expect(fit.hiddenLines).toBe(2 + 1 + 21); // "Here is code:" + blank, the fence opener, 21 code lines
    // On a surface it takes no row more, so as many lines of it are seen.
    expect(codeAir(defaultTuiTheme, 40)).toBe(0);
    expect(fit.rows).toBe(paintedRows(fit.stable, 80, defaultTuiTheme));
  });

  it("keeps the names of a table above its last rows", () => {
    const rows = Array.from({ length: 30 }, (_, i) => `| name ${i} | ${i} |`);
    const fit = fitLiveBody({ stable: ["Here:", "", "| Name | Count |", "|---|---|", ...rows].join("\n"), width: 80, columns: 80, maxRows: 8 });
    expect(fit.stable.split("\n")).toEqual(["| Name | Count |", "|---|---|", ...rows.slice(-6)]);
    expect(fit.rows).toBe(7);
    expect(fit.hiddenLines).toBe(2 + 24);
  });

  it("re-opens a closed code block cut by the budget so its tail keeps the box", () => {
    const stable = ["Here is code:", "", "```js", ...code, "```", "Done."].join("\n");
    const fit = fitLiveBody({ stable, width: 78, columns: 80, maxRows: 10 });
    expect(fit.stable.split("\n")[0]).toBe("```js");
    expect(fit.stable.endsWith("```\nDone.")).toBe(true);
    expect(fit.rows).toBe(9);
    expect(paintedRows(fit.stable, 80)).toBe(fit.rows);
  });

  it.each([40, 60, 80, 100, 108])("cuts a block of long code lines by the rows they paint at %i columns", (columns) => {
    const stable = ["Here is code:", "", "```ts", ...longCode(12), "```", "Done."].join("\n");
    for (let maxRows = 6; maxRows <= 30; maxRows += 1) {
      const fit = fitLiveBody({ stable, width: columns, columns, maxRows });
      expect({ maxRows, rows: fit.rows }).toEqual({ maxRows, rows: paintedRows(fit.stable, columns) });
      expect(fit.rows + (fit.hiddenLines > 0 ? 1 : 0)).toBeLessThanOrEqual(maxRows);
      expect(fit.stable.endsWith("```\nDone.")).toBe(true);
      // Whole lines: the rest of a cut one would have the colours of another line. Only a line that alone is too high is cut.
      const shown = fit.hiddenLines === 0 ? [] : fit.stable.split("\n").slice(1, -2);
      const whole = shown.filter((line) => longCode(12).includes(line)).length;
      expect(whole === shown.length || whole === 0, fit.stable).toBe(true);
    }
  }, 60_000);

  it("counts only about as many lines as the screen has rows, however long the reply", () => {
    const marks = (count: number): string[] => Array.from({ length: count }, (_, i) => `// ${i} e\u0301te\u0301 ${"wide 全角 ".repeat(6)}`);
    const replies = {
      oneBlock: ["```ts", ...marks(3000), "```", "The reply goes on."],
      manyBlocks: Array.from({ length: 300 }, () => ["```ts", ...marks(10), "```", ""]).flat(),
      prose: marks(3000)
    };
    for (const [name, lines] of Object.entries(replies)) {
      const before = wraps.count;
      const fit = fitLiveBody({ stable: lines.join("\n"), width: 78, columns: 80, maxRows: 14 });
      expect({ name, few: wraps.count - before <= 60 }).toEqual({ name, few: true });
      expect({ name, rows: fit.rows }).toEqual({ name, rows: paintedRows(fit.stable, 80) });
      expect(fit.rows).toBeLessThanOrEqual(13);
      expect(fit.hiddenLines).toBeGreaterThan(name === "oneBlock" ? 2900 : 2800);
    }
  }, 60_000);

  it("counts the end of a diagram as code when no box character is left in it", () => {
    const stable = ["```", "┌────┐", ...longCode(6), "```"].join("\n");
    const fit = fitLiveBody({ stable, width: 40, columns: 40, maxRows: 6 });
    expect(fit.rows).toBeLessThanOrEqual(5);
    expect(paintedRows(fit.stable, 40)).toBe(fit.rows);
  });

  it.each([40, 60, 80, 100, 200])("the whole live block stays in its rows while long code streams at %i columns", (columns) => {
    const lines = ["Here is the change:", "", "```ts", ...longCode(6), "```", "First part done.", "", "```ts", ...longCode(6), "```", "Second part done."];
    for (let n = 1; n <= lines.length; n += 1) {
      const frame = renderToString(
        <StreamingAssistant theme={plainTuiTheme} streamingText={`${lines.slice(0, n).join("\n")}\n`} tools={[]} columns={columns} maxRows={14} />,
        { columns }
      );
      expect({ n, fits: frame.split("\n").length <= 14 }).toEqual({ n, fits: true });
    }
  }, 60_000);

  it("shows the last rows of one block that alone is taller than the budget", () => {
    const paragraph = Array.from({ length: 200 }, (_, i) => `w${i}`).join(" ");
    const fit = fitLiveBody({ stable: paragraph, width: 40, columns: 42, maxRows: 5 });
    expect(fit.tailRows).toHaveLength(4);
    expect(fit.tailRows.at(-1)).toContain("w199");
    expect(fit.hiddenLines).toBeGreaterThan(0);
  });
});

describe("live-viewport: sharing the block's budget", () => {
  it("derives the block budget from the terminal and the rest of the live region", () => {
    expect(liveBlockRowBudget(30, 6)).toBe(22);
    expect(liveBlockRowBudget(10, 30)).toBe(MIN_LIVE_BLOCK_ROWS);
  });

  it("limits the whole region to one row under the terminal", () => {
    expect(liveRegionRowLimit(30)).toBe(29); // Ink clears the screen only once a frame reaches `rows`
    expect(liveRegionRowLimit(24)).toBe(23);
  });

  it("folds an oversized tool lane and caps verbose thinking once the answer streams", () => {
    const plan = planLiveBlock({ maxRows: 20, settledCount: 4, toolRows: Array.from({ length: 12 }, () => 1), thinking: true, thinkingTextRows: 40, hasAnswer: true, extraRows: 1 });
    // 18 rows after the empty row and the cursor → lane ≤ 9 (8 newest tools + the note), thinking 2 + 2, body the rest.
    expect(plan).toEqual({ settledShown: 0, toolsShown: 8, laneHidden: 8, laneNote: true, thinkingShown: true, thinkingTextRows: 2, bodyRows: 5 });
    const total = 1 + 1 + (plan.toolsShown + plan.settledShown + 1) + (2 + plan.thinkingTextRows) + plan.bodyRows;
    expect(total).toBeLessThanOrEqual(20);
  });

  it("holds a floor-sized budget: the lane, its note and thinking drop before the body's one row", () => {
    const toolRows = [1, 2, 1];
    const rowsOf = (plan: ReturnType<typeof planLiveBlock>, extraRows: number): number =>
      1 + extraRows + plan.settledShown + toolRows.slice(toolRows.length - plan.toolsShown).reduce((sum, r) => sum + r, 0)
      + (plan.laneNote ? 1 : 0) + (plan.thinkingShown ? 2 + plan.thinkingTextRows : 0) + plan.bodyRows;
    for (const thinking of [false, true]) {
      for (const extraRows of [0, 1]) {
        for (let maxRows = MIN_LIVE_BLOCK_ROWS; maxRows <= 12; maxRows += 1) {
          const plan = planLiveBlock({ maxRows, settledCount: 2, toolRows, thinking, thinkingTextRows: 6, hasAnswer: true, extraRows });
          expect(rowsOf(plan, extraRows), JSON.stringify({ thinking, extraRows, maxRows, plan })).toBeLessThanOrEqual(maxRows);
          expect(plan.bodyRows).toBeGreaterThanOrEqual(1);
        }
      }
    }
    const floor = planLiveBlock({ maxRows: 4, settledCount: 0, toolRows: [1, 1], thinking: false, thinkingTextRows: 0, hasAnswer: true, extraRows: 1 });
    expect(floor).toEqual({ settledShown: 0, toolsShown: 0, laneHidden: 2, laneNote: true, thinkingShown: false, thinkingTextRows: 0, bodyRows: 1 });
  });
});

describe("a reply in a small window", () => {
  const REPLY = "The first point is about the parser.\n\nThe second point is about the cache.\n\nThe third point is about the disk.\n";
  const fitAt = (stable: string, maxRows: number) => fitLiveBody({ stable, width: 78, columns: 80, maxRows });

  it.each([2, 3])("shows words of it at every moment when it has %i rows", (maxRows) => {
    for (let end = 1; end <= REPLY.length; end += 1) {
      const arrived = REPLY.slice(0, end);
      const fit = fitAt(arrived, maxRows);
      expect(`${fit.stable}${fit.tailRows.join("")}`.trim(), JSON.stringify(arrived)).not.toBe("");
      expect(fit.rows + (fit.hiddenLines > 0 ? 1 : 0), JSON.stringify(arrived)).toBeLessThanOrEqual(maxRows);
    }
  });

  it.each([MIN_LIVE_BLOCK_ROWS, MIN_LIVE_BLOCK_ROWS + 1])("the block of %i rows shows words of it from its first line on, also while a line is on its way", (maxRows) => {
    const text = `${REPLY}\n\`\`\`js\nconst point = 4;\nconst last = 5;\n\`\`\`\nThe last words.\n`;
    for (let end = 1; end <= text.length; end += 1) {
      const frame = renderToString(
        <StreamingAssistant theme={plainTuiTheme} streamingText={text.slice(0, end)} tools={[]} columns={80} maxRows={maxRows} />,
        { columns: 80 }
      );
      expect(frame, JSON.stringify(text.slice(0, end))).toMatch(/point|parser|cache|disk|const|last|The|thinking/u);
      expect(frame.split("\n").length, frame).toBeLessThanOrEqual(maxRows);
    }
  }, 60_000);

  it("keeps the newest words when a blank line arrives behind them, and counts what is above them", () => {
    expect(fitAt("one\n\ntwo\n\nthree\n\n", 2)).toMatchObject({ stable: "three", hiddenLines: 4, rows: 1 });
  });

  it("does the same for a code block that is still open", () => {
    const fit = fitLiveBody({ stable: "one\n```js\nconst a = 1;", width: 78, columns: 80, maxRows: 2 });
    expect(fit).toMatchObject({ stable: "", tailRows: ["const a = 1;"], rows: 1 });
  });

  it("counts no earlier line when only blank lines did not fit", () => {
    expect(fitAt("one\n\n\n", 2)).toMatchObject({ hiddenLines: 0, rows: 1 });
  });

  it("leaves a reply that fits as it came, its blank lines too", () => {
    expect(fitAt("one\n\n", 5)).toMatchObject({ stable: "one\n\n", hiddenLines: 0 });
  });
});

describe("the line that is being written", () => {
  const LINE = "The checkout is slow because the cart asks the price service once **for every single item in it**, one after the other, and `getPrice(item.id)` waits each time for [the service](https://example.com/prices) of the shop.";

  it("stands there by its full rows, which are those of the whole line", () => {
    for (const width of [24, 40, 61, 90]) {
      const whole = renderToString(<Markdown theme={plainTuiTheme} text={LINE} columns={width} />, { columns: width }).split("\n");
      let most = 0;
      for (let end = 1; end <= LINE.length; end += 1) {
        const text = fullRows(LINE.slice(0, end), width, width);
        const rows = text === "" ? [] : renderToString(<Markdown theme={plainTuiTheme} text={text} columns={width} />, { columns: width }).split("\n");
        for (const [k, row] of rows.entries()) expect(whole[k]!.startsWith(row.trimEnd()), JSON.stringify({ width, end, row, whole: whole[k] })).toBe(true);
        expect(text).not.toMatch(/\[[^\]]*$/u);
        // Only where a link begins can a row wait for the end of the link.
        if (!LINE.slice(0, end).includes("[")) rows.forEach((row, k) => expect(row.trimEnd()).toBe(whole[k]!.trimEnd()));
        expect(rows.length).toBeGreaterThanOrEqual(most);
        most = rows.length;
      }
      expect(most).toBeGreaterThanOrEqual(whole.length - 3); // the last one is not full, and the link is over two
    }
  }, 60_000);

  it("says nothing of what can become something else: a table, code, a link, a formula, the sign of a list", () => {
    for (const line of ["| a | b", "```js", "$$ x", "[the gui", "[the guide](https://exa", "-", "- ", "## ", "1.", "> "]) expect(fullRows(line, 40, 40, true)).toBe("");
    expect(fullRows("see [the guide](https://exa", 40, 40, true)).toBe("see");
    expect(fullRows("it costs $20 and ", 40, 40, true)).toBe("it costs $20 and");
    expect(fullRows("## What I wou", 40, 40, true)).toBe("## What I");
  });
});

describe("a line that is very long", () => {
  it.each(["[", "$", "*", "`", "~~", "](", "a ", "\\("])("takes time in proportion to its length: %s", (sign) => {
    const milliseconds = (length: number): number => Math.min(...[1, 2, 3].map(() => {
      const started = performance.now();
      fullRows(`see ${sign.repeat(length / sign.length)}`, 80, 80);
      return performance.now() - started;
    }));
    const short = milliseconds(4_096);
    expect(milliseconds(32_768)).toBeLessThan(short * 24 + 60);
  }, 60_000);
});

describe("foldCode", () => {
  it("gives rows that are together the line, each in its room", () => {
    for (const line of ["", "short", ...longCode(2), "x".repeat(200), "全角".repeat(40), `    ${"a b ".repeat(60)}`, "  "]) {
      for (const room of [12, 40, 77]) {
        const rows = foldCode(line, room);
        expect(rows.join("")).toBe(line);
        for (const row of rows) expect(textRowCount(row.trimEnd(), room)).toBe(1);
      }
    }
  });
});
