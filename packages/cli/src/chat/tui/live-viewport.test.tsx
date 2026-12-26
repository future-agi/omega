import { pageColumns } from "./page.js";
import { describe, expect, it, vi } from "vitest";
import { Box, Text, renderToString } from "ink";
import { Markdown } from "./components/Markdown.js";
import { StreamingAssistant } from "./components/StreamingAssistant.js";
import { plainTuiTheme } from "./theme.js";
import {
  MIN_LIVE_BLOCK_ROWS,
  estimateMarkdownRows,
  fitLiveBody,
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
function paintedRows(text: string, columns: number): number {
  const frame = renderToString(
    <Box flexDirection="column"><Markdown theme={plainTuiTheme} text={text} columns={columns} /></Box>,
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
  // A diff and a box-drawing diagram keep one row a line, however long.
  "```diff\n@@ -1 +1 @@\n-" + "old ".repeat(70) + "\n+" + "新しい ".repeat(50) + "\n```",
  "```\n┌" + "─".repeat(230) + "┐\n" + "a line of the diagram with 全角 text ".repeat(8) + "\n```",
  // Only a line of the opening mark, as long and with nothing after it, closes a block.
  "````md\n```js\nconst inner = 1;\n```\n````\nafter\n\n~~~\n```\n~~~\nend",
  "```a``` is code in a sentence\n\nnext"
];

/** Long code lines with wide characters: `count` of them, each on several rows of a narrow terminal. */
const longCode = (count: number): string[] => Array.from({ length: count }, (_, i) =>
  `  const total${i} = await computeInvoiceTotal(customer, orders.filter((o) => o.region === "地域-${i}"), { currency: "EUR", rounding: "half-even" });`);

describe("live-viewport: row estimates match what Ink paints", () => {
  for (const columns of [20, 40, 60, 80, 100, 120, 200]) {
    it(`markdown bodies at ${columns} columns`, () => {
      for (const text of CORPUS) {
        expect({ text: text.slice(0, 40), rows: estimateMarkdownRows(text, pageColumns(columns), columns) })
          .toEqual({ text: text.slice(0, 40), rows: paintedRows(text, columns) });
      }
    });
  }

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
    const fit = fitLiveBody({ stable, pending: [], width: 38, columns: 40, maxRows: 5 });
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
    const fit = fitLiveBody({ stable: "a\nb", pending: ["```js", "x"], width: 78, columns: 80, maxRows: 10 });
    expect(fit).toEqual({ stable: "a\nb", pending: ["```js", "x"], tailRows: [], hiddenLines: 0, rows: 4 });
  });

  it("gives the open block its tail first and hides the rest behind one note row", () => {
    const fit = fitLiveBody({ stable: "Here is code:\n", pending: ["```js", ...code], width: 78, columns: 80, maxRows: 10 });
    expect(fit.pending).toEqual(code.slice(-9));
    expect(fit.stable).toBe("");
    expect(fit.rows + 1).toBeLessThanOrEqual(10);
    expect(fit.hiddenLines).toBe(2 + 1 + 21); // "Here is code:" + blank, the fence opener, 21 code lines
  });

  it("re-opens a closed code block cut by the budget so its tail keeps the box", () => {
    const stable = ["Here is code:", "", "```js", ...code, "```", "Done."].join("\n");
    const fit = fitLiveBody({ stable, pending: [], width: 78, columns: 80, maxRows: 10 });
    expect(fit.stable.split("\n")[0]).toBe("```js");
    expect(fit.stable.endsWith("```\nDone.")).toBe(true);
    expect(fit.rows).toBe(9);
    expect(paintedRows(fit.stable, 80)).toBe(fit.rows);
  });

  it.each([40, 60, 80, 100, 200])("cuts a block of long code lines by the rows they paint at %i columns", (columns) => {
    const stable = ["Here is code:", "", "```ts", ...longCode(12), "```", "Done."].join("\n");
    for (let maxRows = 6; maxRows <= 30; maxRows += 1) {
      const fit = fitLiveBody({ stable, pending: [], width: pageColumns(columns), columns, maxRows });
      expect({ maxRows, rows: fit.rows }).toEqual({ maxRows, rows: paintedRows(fit.stable, columns) });
      expect(fit.rows + (fit.hiddenLines > 0 ? 1 : 0)).toBeLessThanOrEqual(maxRows);
      if (fit.hiddenLines > 0) expect(fit.rows).toBe(maxRows - 1); // the last rows of a code line fill what is left
      expect(fit.stable.endsWith("```\nDone.")).toBe(true);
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
      const fit = fitLiveBody({ stable: lines.join("\n"), pending: [], width: 78, columns: 80, maxRows: 14 });
      expect({ name, few: wraps.count - before <= 60 }).toEqual({ name, few: true });
      expect({ name, rows: fit.rows }).toEqual({ name, rows: paintedRows(fit.stable, 80) });
      expect(fit.rows).toBeLessThanOrEqual(13);
      expect(fit.hiddenLines).toBeGreaterThan(2900);
    }
  }, 60_000);

  it("counts the end of a diagram as code when no box character is left in it", () => {
    const stable = ["```", "┌────┐", ...longCode(6), "```"].join("\n");
    const fit = fitLiveBody({ stable, pending: [], width: 40, columns: 40, maxRows: 5 });
    expect(fit.rows).toBe(4);
    expect(paintedRows(fit.stable, 40)).toBe(4);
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
    const fit = fitLiveBody({ stable: paragraph, pending: [], width: 40, columns: 42, maxRows: 5 });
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
