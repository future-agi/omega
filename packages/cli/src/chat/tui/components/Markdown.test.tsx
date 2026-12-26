import { describe, expect, it } from "vitest";
import { Box } from "ink";
import { render } from "ink-testing-library";
import { Markdown } from "./Markdown.js";
import { defaultTuiTheme } from "../theme.js";

describe("Markdown (Ink renderer)", () => {
  it("renders a heading, inline emphasis, and a fenced code block, stripping markers", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"# Hi\n**bold** and `code`\n```\nx=1\n```"} />
    );
    const frame = lastFrame() ?? "";
    // Content survives.
    expect(frame).toContain("Hi");
    expect(frame).toContain("bold");
    expect(frame).toContain("code");
    expect(frame).toContain("x=1");
    // Markers are stripped (this is what actually proves rendering, not just passthrough).
    expect(frame).not.toContain("**");
    expect(frame).not.toContain("# Hi");
    expect(frame).not.toContain("```");
    unmount();
  });

  it("draws code inside bold and italic words without its backticks, in a table too", () => {
    const text = "See **`/cost`** or **run `npm test` now**, *`add.js`*.\n\n| Command | What |\n|---|---|\n| **`/cost` now** | shows it |";
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={text} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("See /cost or run npm test now, add.js.");
    expect(frame).toMatch(/^\/cost now │ shows it/mu);
    expect(frame).not.toMatch(/[`*]/u);
    unmount();
  });

  it("keeps the stars of a product and of a power", () => {
    const lines = ["2*3*4 = 24", "10 * 5 * 2 = 100", "2 ** 3 ** 2 = 512", "2**3**2 = 512", "area = w*h*d", "f(x)*g(x)*h(x)", "x**2 + y**2 = z**2", "2**n + 3**n", "files *.js,*.ts", "char *a,*b;", "f(*args, **kwargs)"];
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={[...lines, "**a** * **b** and (*so*)", "3**种方法** and the 1**st** place, Hyper**T**ext"].join("\n")} />);
    expect((lastFrame() ?? "").split("\n")).toEqual([...lines, "a * b and (so)", "3种方法 and the 1st place, HyperText"]);
    unmount();
  });

  it("renders multiple inline tokens on one line", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"plain *italic* then **strong** end"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("plain");
    expect(frame).toContain("italic");
    expect(frame).toContain("strong");
    expect(frame).toContain("end");
    expect(frame).not.toContain("*");
    unmount();
  });

  it("renders bulleted and numbered lists with bullets", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"- first item\n- second item\n1. step one"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("first item");
    expect(frame).toContain("second item");
    expect(frame).toContain("step one");
    expect(frame).toContain("•");
    unmount();
  });

  it("sets a quote in, with no mark a copy would carry", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"> quoted text"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/^ {2}quoted text$/mu);
    unmount();
  });

  it("renders a whole-message JSON dump as code, not as a pipe table", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={'{"name":"omega","pipe":"a | b"}'} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain('{"name":"omega","pipe":"a | b"}');
    expect(frame).not.toContain("| Name |");
    unmount();
  });

  it("does not re-parse markdown inside a fenced code block", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"```\n**not bold** here\n```"} />
    );
    const frame = lastFrame() ?? "";
    // Verbatim inside a fence — markers preserved.
    expect(frame).toContain("**not bold**");
    unmount();
  });

  it("renders task lists with ☑/☐ glyphs, stripping the [x]/[ ] markers (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"- [x] shipped\n- [ ] pending"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("☑ shipped");
    expect(frame).toContain("☐ pending");
    expect(frame).not.toContain("[x]");
    expect(frame).not.toContain("[ ]");
    unmount();
  });

  it("renders --- as a hairline rule, not literal dashes (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"above\n---\nbelow"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/─{10,}/);
    expect(frame).not.toContain("---");
    unmount();
  });

  it("indents nested list items under their parent (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"- parent\n  - child"} />
    );
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines[0]).toMatch(/^• parent/);
    expect(lines[1]).toMatch(/^ {2}• child/);
    unmount();
  });

  it("wrapped list-item lines continue under the text, not the marker (W1-14 hanging indent)", () => {
    const long = Array.from({ length: 40 }, () => "word").join(" ");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={`- ${long}`} />);
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toMatch(/^• word/);
    expect(lines[1]).toMatch(/^ {2}word/); // continuation aligns under the text column, past the marker
    unmount();
  });

  it("emits an OSC-8 hyperlink for http(s) links and keeps the muted (url) suffix (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"see [docs](https://x.dev/guide) now"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("\u001B]8;;https://x.dev/guide\u0007docs\u001B]8;;\u0007");
    expect(frame).toContain("(https://x.dev/guide)"); // non-supporting terminals still see the URL
    unmount();
  });

  it("never emits OSC-8 for a non-http(s) URL — styled label + suffix only (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"[evil](javascript:alert(1))"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("\u001B]8");
    expect(frame).toContain("evil");
    unmount();
  });

  it("renders a fitting pipe table as a real grid (W2-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"| Name | Role |\n|------|------|\n| Ada  | eng  |"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Name │ Role");
    expect(frame).toContain("─┼─");
    expect(frame).toContain("Ada");
    expect(frame).not.toContain("|"); // raw source pipes are gone
    unmount();
  });

  it("transposes an over-wide table to key/value records at a narrow width (W2-14)", () => {
    const wide = [
      "| Name | Role | Team | Location | Started | Notes |",
      "|---|---|---|---|---|---|",
      "| Ada | eng | core | Berlin | 2021 | writes the kernels |"
    ].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={wide} columns={30} />);
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("|"); // never the raw over-wide grid
    const lines = frame.split("\n");
    expect(lines.some((l) => l.includes("Name") && l.includes("Ada"))).toBe(true);
    expect(lines.some((l) => l.includes("Location") && l.includes("Berlin"))).toBe(true);
    unmount();
  });

  it("token-highlights a tagged code fence without altering the visible source (W4-05)", () => {
    const src = ["```ts", 'const greeting = "hi"; // note', "function run() { return 42 }", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={src} />);
    const frame = lastFrame() ?? "";
    // Every character of the source survives verbatim — highlighting only adds (stripped-in-test) color.
    expect(frame).toContain('const greeting = "hi"; // note');
    expect(frame).toContain("function run() { return 42 }");
    expect(frame).not.toContain("```");
    unmount();
  });

  it("preserves multi-line strings inside a code fence line-for-line (W4-05)", () => {
    const src = ["```js", "const t = `line one", "line two`;", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={src} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("line one");
    expect(frame).toContain("line two`;");
    unmount();
  });

  it("unwraps a whole-message ```md wrapper instead of rendering one giant code block (W2-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"```md\n# Title\n**bold** body\n```"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Title");
    expect(frame).toContain("bold");
    expect(frame).not.toContain("```");
    expect(frame).not.toContain("**"); // emphasis parsed, not shown verbatim
    expect(frame).not.toContain("#"); // heading parsed
    unmount();
  });

  it("renders a display math block as unicode, dropping the $$ delimiters (W4-07)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"$$\nE = mc^2\n$$"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("E = mc²");
    expect(frame).not.toContain("$$");
    unmount();
  });

  it("renders inline $…$ math as unicode inside a paragraph (W4-07)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"kinetic energy $E = mc^2$ here"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("E = mc²");
    expect(frame).toContain("kinetic energy");
    expect(frame).toContain("here");
    expect(frame).not.toContain("$");
    unmount();
  });

  it("shows a model's formula in brackets as a sentence a person can read", () => {
    const text = "Calculate it by:\n\n\\[\n\\frac{2+4+6}{3}=4\n\\]\n\n- for \\(2, 4, 6\\) the mean is **\\(4\\)**";
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={text} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("  (2 + 4 + 6) / 3 = 4");
    expect(frame).toContain("• for 2, 4, 6 the mean is 4");
    expect(frame).not.toMatch(/[\\*{}]/u);
    unmount();
  });

  it("renders inline math in a heading (W4-07)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"# The identity $\\alpha + \\beta$"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("α + β");
    expect(frame).not.toContain("$");
    unmount();
  });

  it("never mangles currency — a non-math $ stays literal (W4-07)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"it costs $20 and $30 total"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("$20");
    expect(frame).toContain("$30");
    unmount();
  });

  it("keeps fenced box diagrams to one terminal row per source line", () => {
    const diagram = "```\n┌───────────────┐\n│ a very wide box that exceeds the viewport │\n└───────────────┘\n```";
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={diagram} columns={24} />);
    const boxRows = (lastFrame() ?? "").split("\n").filter((line) => /[┌│└]/u.test(line)).length;
    expect(boxRows).toBe(3);
    unmount();
  });

  it("renders unfenced box-drawing lines as literal nonwrapping text", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"Flow:\n│ start │ -> │ **end** │"} columns={80} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("│ start │");
    expect(frame).toContain("**end**");
    unmount();
  });

  it("wraps long lines inside normal code fences instead of silently truncating them", () => {
    const sig = "export async function withRetry<T>(fn: () => Promise<T>, opts: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number }): Promise<T>";
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={`\`\`\`ts\n${sig}\n\`\`\``} columns={64} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("withRetry");
    expect(frame).toContain("maxDelayMs: number");
    expect(frame).toContain("Promise<T>");
    expect(frame).not.toContain("…");
    unmount();
  });

  it("shows bold names in a table whole, with no star, when a long cell beside them wraps", () => {
    const table = ["| Day | Workout |", "|---|---|", "| **Monday** | **Easy run:** 20–30 minutes at a conversational pace |",
      "| **Wednesday** | **Intervals:** 5-minute warm-up, then 6 × 1 minute brisk running / 2 minutes easy walking or jogging, followed by a cool-down |"];
    for (const columns of [60, 80, 98]) {
      const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={table.join("\n")} columns={columns} />);
      const frame = lastFrame() ?? "";
      expect(frame).toMatch(/^Monday +│/mu);
      expect(frame).toMatch(/^Wednesday│/mu);
      expect(frame).not.toContain("*");
      unmount();
    }
  });

  it("renders inline markdown inside table cells without raw backticks or asterisks", () => {
    const md = [
      "| Feature | Formula |",
      "|---|---|",
      "| **Backoff** | `baseDelayMs * 2^(attempt-1)` |",
      "| Cap | `Math.min(delay, maxDelayMs)` |"
    ].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={md} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Backoff");
    expect(frame).toContain("baseDelayMs * 2^(attempt-1)");
    expect(frame).toContain("Math.min(delay, maxDelayMs)");
    expect(frame).not.toContain("`");
    expect(frame).not.toContain("**");
    unmount();
  });

  it("draws changed lines without numbers when the agent wrote none", () => {
    const text = ["```diff", " <h1>Shop</h1>", "+<p>new</p>", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={text} columns={80} />);
    // eslint-disable-next-line no-control-regex
    const frame = (lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
    expect(frame.split("\n").filter((line) => line.trim() !== "")).toEqual([" <h1>Shop</h1>", "+<p>new</p>"]);
    unmount();
  });

  it("renders unified diffs inside markdown fences with their line numbers", () => {
    const diff = ["```diff", "@@ -1,2 +1,3 @@", " const a = 1;", "-const b = 2;", "+const b = 3;", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={diff} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/^ 2 {5}-const b = 2;$/mu);
    expect(frame).toMatch(/^ {4}2 {2}\+const b = 3;$/mu);
    unmount();
  });
});

describe("Markdown with a long line", () => {
  it("takes time in proportion to the length of the line", () => {
    const milliseconds = (length: number) => {
      const text = `see ${"[".repeat(length)} end`;
      return Math.min(...[1, 2, 3].map(() => {
        const started = performance.now();
        // Hidden: only the reading of the line is measured, not the wrapping of what it shows.
        render(<Box display="none"><Markdown theme={defaultTuiTheme} text={text} /></Box>).unmount();
        return performance.now() - started;
      }));
    };
    const short = milliseconds(8_192);
    expect(milliseconds(65_536)).toBeLessThan(short * 20 + 20);
  });

  it.each(["", ` ${"word ".repeat(220)}`])("keeps the order of links, pictures and markers", (rest) => {
    const frameOf = (text: string) => {
      const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={text + rest} />);
      const frame = lastFrame();
      unmount();
      return frame;
    };
    expect(frameOf("[[a](b) []( [c]() ***e** `f`")).toContain("[a (b) []( [c]() *e f");
    expect(frameOf("[[a](b) []( [c]() ![](d) ***e** `f`")).toContain("[a (b) []( [c]()\n[image: untitled · d]\n*e f");
  });
});
