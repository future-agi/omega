import { afterEach, describe, expect, it, vi } from "vitest";
import { Box, type DOMElement } from "ink";
import { drawnRows, linkAt } from "../drawn-text.js";
import { COPY_CODE, CopiesOnClick } from "./surface/AnswerParts.js";
import { render } from "ink-testing-library";
import { Markdown } from "./Markdown.js";
import { insideMargins, marginOf } from "../page.js";
import { defaultTuiTheme, plainTuiTheme } from "../theme.js";

afterEach(() => { vi.unstubAllEnvs(); });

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
    expect(frame).toMatch(/│ \/cost now │ shows it │/u);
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

  it("sets a quotation in, with no sign and no line before it, and as high at every drawing", () => {
    const quote = <Markdown theme={defaultTuiTheme} text={"> quoted text\n> and more"} />;
    const { lastFrame, rerender, unmount } = render(quote);
    const frame = lastFrame() ?? "";
    expect(frame.split("\n")).toEqual([" ▎  quoted text", " ▎  and more"]);
    rerender(<Markdown theme={plainTuiTheme} text={"> quoted text\n> and more"} />);
    expect((lastFrame() ?? "").split("\n")).toEqual([" ▎  quoted text", " ▎  and more"]);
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

  it("--- is one more empty row, no line (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"above\n\n---\n\nbelow"} />
    );
    expect((lastFrame() ?? "").split("\n").map((row) => row.trim())).toEqual(["above", "", expect.stringMatching(/^─+$/u), "below"]);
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
    vi.stubEnv("TERM", "xterm-256color");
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

  it("renders a fitting pipe table in columns, with no line (W2-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"| Name | Role |\n|------|------|\n| Ada  | eng  |"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame.split("\n")).toEqual([
      "┌──────┬──────┐",
      "│ Name │ Role │",
      "├──────┼──────┤",
      "│ Ada  │ eng  │",
      "└──────┴──────┘",
    ]);
    expect(frame).not.toContain("|"); // raw source pipes are gone
    unmount();
  });

  it("makes an entry of each row of a table that does not fit, with no column lost (W2-14)", () => {
    const wide = [
      "| Name | Role | Team | Location | Started | Notes |",
      "|---|---|---|---|---|---|",
      "| Ada | eng | core | Berlin | 2021 | writes the kernels |"
    ].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={wide} columns={30} />);
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("|"); // never the raw over-wide grid
    const lines = frame.split("\n");
    expect(lines).toEqual(["Ada", "Role       eng", "Team       core", "Location   Berlin", "Started    2021", "Notes      writes the kernels"]);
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
    expect(frame).toContain("    (2 + 4 + 6) / 3 = 4");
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
    expect(boxRows).toBeGreaterThanOrEqual(3);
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
    const frame = (lastFrame() ?? "").replace(/\s+/gu, " ");
    expect(frame).toContain("withRetry");
    expect(frame).toContain("maxDelayMs: number");
    expect(frame).toContain("Promise<T>");
    expect(frame).not.toContain("…");
    unmount();
  });

  it("shows bold names in a table whole, with no star, when a long cell beside them wraps, and room between the rows", () => {
    const table = ["| Day | Workout |", "|---|---|", "| **Monday** | **Easy run:** 20–30 minutes at a conversational pace |",
      "| **Wednesday** | **Intervals:** 5-minute warm-up, then 6 × 1 minute brisk running / 2 minutes easy walking or jogging, followed by a cool-down |"];
    for (const columns of [60, 80, 98]) {
      const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={table.join("\n")} columns={columns} />);
      const frame = lastFrame() ?? "";
      expect(frame).toContain("Monday");
      expect(frame).toContain("Easy run:");
      expect(frame).toContain("Wednesday");
      expect(frame).toContain("Intervals:");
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

  it("resolves reference-style links and hides their definitions", () => {
    const md = ["See [ref][r1] and [Docs].", "", "[r1]: https://a.test/x", "[docs]: https://b.test", "```", "[r2]: kept", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={md} columns={80} />);
    // Drop OSC-8 hyperlink wrappers so the painted text can be compared.
    const frame = (lastFrame() ?? "").replace(/\u001b\]8;;[^\u0007]*\u0007/g, "");
    expect(frame).toContain("ref (https://a.test/x)");
    expect(frame).toContain("Docs (https://b.test)");
    expect(frame).not.toContain("[r1]");
    expect(frame).not.toContain("[docs]:");
    expect(frame).toContain("[r2]: kept");
    unmount();
  });

  it("keeps unused or non-link definition-like lines visible", () => {
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={"[1]: https://a.test\n[Note]: important"} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("[1]: https://a.test");
    expect(frame).toContain("[Note]: important");
    unmount();
  });

  it("keeps bold and code styling when a wrapped table cell breaks across lines", () => {
    const md = ["| Name | Notes |", "|---|---|", "| **TypeScript** | a **very important** note about `Retry-After` things that wrap |"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={md} columns={30} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("TypeScri");
    expect(frame).not.toContain("*");
    expect(frame).not.toContain("`");
    unmount();
  });

  it("draws changed lines without numbers when the agent wrote none", () => {
    const text = ["```diff", " <h1>Shop</h1>", "+<p>new</p>", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={text} columns={80} />);
    // eslint-disable-next-line no-control-regex
    const frame = (lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
    expect(frame.split("\n").map((line) => line.trimEnd().replace(/^▎ ?/u, "")).filter((line) => !/^(?:[┌└]?─+|▄*|▀*)$/u.test(line) && !/^\s*\[Copy\]$/u.test(line))).toEqual([" <h1>Shop</h1>", "+<p>new</p>"]);
    unmount();
  });

  it("renders unified diffs inside markdown fences with their line numbers", () => {
    const diff = ["```diff", "@@ -1,2 +1,3 @@", " const a = 1;", "-const b = 2;", "+const b = 3;", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={diff} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/2 {5}-const b = 2;/u);
    expect(frame).toMatch(/2 {2}\+const b = 3;/u);
    unmount();
  });
});

describe("Markdown: a block of code", () => {
  const code = ["```ts title=a.ts", "const a = 1;", "", "    return a;", "```"].join("\n");
  const cells = (text: string): string => text.replace(/\u001b\[[0-9;]*m/gu, "");

  it("stands directly under the name of its file, with no empty row round it, in both ways of scrolling", () => {
    for (const wholeCode of [true, false]) {
      const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={code} columns={60} wholeCode={wholeCode} />);
      const rows = cells(lastFrame() ?? "").split("\n");
      const body = rows.map((row) => row.trimEnd()).filter((r) => !/^(?:▄+|▀+)$/u.test(r));
      expect(body[0]).toContain("a.ts");
      expect(body.slice(1).map((r) => r.replace(/^▕/u, ""))).toEqual(["const a = 1;", "", "    return a;"]);
      unmount();
    }
  });

  it("has nothing round it where the palette has no fill, and no name when the model wrote none", () => {
    const { lastFrame, unmount } = render(<Markdown theme={plainTuiTheme} text={code} columns={60} wholeCode />);
    expect(cells(lastFrame() ?? "").split("\n").map((row) => row.trimEnd())).toEqual(["a.ts", "const a = 1;", "", "    return a;"]);
    unmount();
    const plain = render(<Markdown theme={plainTuiTheme} text={"```ts\nconst a = 1;\n```"} columns={60} />);
    expect(cells(plain.lastFrame() ?? "")).toBe("const a = 1;");
    plain.unmount();
  });

  it("looks from its first line on as it does at the end", () => {
    const rowsOf = (text: string): readonly string[] => {
      const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={text} columns={60} />);
      const rows = (lastFrame() ?? "").split("\n");
      unmount();
      return rows;
    };
    const lines = code.split("\n");
    const whole = rowsOf(code);
    expect(rowsOf(lines.slice(0, -1).join("\n"))).toEqual(whole);
    // One line less: every row above the last one stands already, in the same colours.
    expect(rowsOf(lines.slice(0, 2).join("\n")).slice(0, -1)).toEqual(whole.slice(0, 3));
  });

  it("goes on in the next row, set in by two, with nothing cut", () => {
    const line = `  if (${"value && ".repeat(9)}done) return;`;
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={`\`\`\`js\n${line}\n\`\`\``} columns={50} />);
    const rows = cells(lastFrame() ?? "").split("\n").map((row) => row.trimEnd()).filter((row) => !/^(?:[┌└]?─+|▄+|▀+)$/u.test(row));
    const codeRows = rows.slice(1).map((row) => row.replace(/^▎ ?/u, ""));
    expect(codeRows.length).toBeGreaterThan(1);
    expect(codeRows[0]).toMatch(/^ {2}if \(value/u);
    for (const row of codeRows.slice(1)) expect(row).toMatch(/^ {4}\S/u);
    expect(codeRows.map((row) => row.trim()).join(" ")).toBe(line.trim());
    unmount();
  });

  it("copies the code letter for letter with a click on `[Copy]`, and on nothing else", () => {
    const written = "const a = 1;\n\tif (a) {\n    go();\n  }";
    let boxNode: DOMElement | undefined;
    const { lastFrame, unmount } = render(
      <CopiesOnClick.Provider value>
        <Box ref={(node) => { boxNode = node ?? undefined; }} flexDirection="column">
          <Markdown theme={defaultTuiTheme} text={`Run:\n\n\`\`\`ts src/a.ts\n${written}\n\`\`\``} columns={60} />
        </Box>
      </CopiesOnClick.Provider>,
    );
    const rows = cells(lastFrame() ?? "").split("\n");
    const row = rows.findIndex((one) => one.includes("[Copy]"));
    expect(rows[row]).toContain("src/a.ts · TypeScript");
    const col = rows[row]!.indexOf("[Copy]");
    for (const at of [col, col + 5]) expect(linkAt(boxNode!, row, at)).toEqual({ address: `${COPY_CODE}${written}`, from: col, to: col + 5 });
    for (const [y, x] of [[row, col - 1], [row, col + 6], [row, 4], [row - 1, col], [row + 1, col]] as const)
      expect(linkAt(boxNode!, y, x), `${y} ${x}`).toBeUndefined();
    // Neither the words nor the address go to the terminal, and marking the block copies the code alone.
    expect(lastFrame()).not.toContain(COPY_CODE);
    expect(drawnRows(boxNode!).flat().map((piece) => piece.text).join("\n")).not.toMatch(/Copy|TypeScript/u);
    unmount();
  });

  it("shows a soft language label on surfaced code fences without a file name, and omits it on diff fences", () => {
    const cmd = render(<Markdown theme={defaultTuiTheme} text={"```bash\npnpm test\n```"} columns={60} />);
    const cmdRows = cells(cmd.lastFrame() ?? "").split("\n").map((r) => r.trimEnd()).filter((r) => !/^(?:▄+|▀+)$/u.test(r));
    expect(cmdRows[0]).toContain("Command");
    // Nothing says that it copies where no click reaches the chat.
    expect(cmdRows[0]).not.toContain("[Copy]");
    expect(cmdRows[1]).toContain("pnpm test");
    cmd.unmount();
    // Where the terminal itself marks and copies there is none: it would be copied with the line.
    const printed = render(<Markdown theme={defaultTuiTheme} text={"```bash\npnpm test\n```"} columns={60} wholeCode />);
    expect(cells(printed.lastFrame() ?? "")).toContain("pnpm test");
    printed.unmount();

    let boxNode: DOMElement | undefined;
    const copyCheck = render(
      <Box ref={(node) => { boxNode = node ?? undefined; }} flexDirection="column">
        <Markdown theme={defaultTuiTheme} text={"Run:\n\n```bash\npnpm test\n```"} columns={60} />
      </Box>,
    );
    const copied = drawnRows(boxNode!).flatMap((row) => row.map((piece) => piece.text)).join("\n");
    expect(copied).toContain("pnpm test");
    expect(copied).not.toContain("Command");
    copyCheck.unmount();

    const diff = render(<Markdown theme={defaultTuiTheme} text={"```diff\n--- a/app.ts\n+++ b/app.ts\n@@ -1,1 +1,1 @@\n-const port = 3000;\n+const port = 8080;\n```"} columns={60} />);
    const diffPlain = cells(diff.lastFrame() ?? "");
    expect(diffPlain).not.toContain("Diff");
    expect(diffPlain).toContain("-const port = 3000;");
    expect(diffPlain).toContain("+const port = 8080;");
    diff.unmount();

    for (const tag of ["__proto__", "constructor", "toString"]) {
      const protoFence = render(<Markdown theme={defaultTuiTheme} text={`\`\`\`${tag}\nconst x = 1;\n\`\`\``} columns={60} />);
      const protoRows = cells(protoFence.lastFrame() ?? "").split("\n").map((r) => r.trimEnd()).filter((r) => !/^(?:─+|▄+|▀+)$/u.test(r));
      expect(protoRows).toEqual(["const x = 1;"]);
      protoFence.unmount();
    }
  });

  it("renders <br> inside markdown table cells as stacked lines rather than raw HTML tags", () => {
    const table = [
      "| Log | Event |",
      "|---|---|",
      "| msg-broker.log:12096<br>05:40:33 | **start<br/>done** |",
    ].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={plainTuiTheme} text={table} columns={80} />);
    const plain = cells(lastFrame() ?? "");
    expect(plain).not.toContain("<br");
    expect(plain.split("\n").map((r) => r.trimEnd())).toEqual([
      "┌──────────────────────┬───────┐",
      "│ Log                  │ Event │",
      "├──────────────────────┼───────┤",
      "│ msg-broker.log:12096 │ start │",
      "│ 05:40:33             │ done  │",
      "└──────────────────────┴───────┘",
    ]);
    unmount();
  });

  it("never breaks between two brackets, and breaks behind a comma", () => {
    const { lastFrame, unmount } = render(<Markdown theme={plainTuiTheme} text={"```js\nconst prices = await getPrices(items.map((item) => item.id));\ncall(first,second,third,fourth,fifth,sixth)\n```"} columns={36} />);
    expect(cells(lastFrame() ?? "").split("\n").map((row) => row.trimEnd())).toEqual([
      "const prices = await getPrices(", "  items.map((item) => item.id));", "call(first,second,third,fourth,", "  fifth,sixth)"]);
    unmount();
  });

  it("stands in one piece from the first column on where the terminal marks and copies by itself", () => {
    const line = `curl ${"--header 'a: b' ".repeat(6)}end`;
    const { lastFrame, unmount } = render(
      <Box paddingX={marginOf(68)}><Markdown theme={defaultTuiTheme} text={`\`\`\`bash\n${line}\n\`\`\``} columns={insideMargins(68)} wholeCode /></Box>
    );
    expect(cells(lastFrame() ?? "").trimEnd()).toBe(line);
    unmount();
  });
});

describe("Markdown: the room between the parts", () => {
  it("a heading stands on the words and the list that belong to it, and one row apart from everything else", () => {
    const text = "Words.\n## One\n\n1. first\n2. second\n\n\n\n## Two\n\n| a | b |\n|---|---|\n| c | d |\nmore words\n\n";
    const { lastFrame, unmount } = render(<Markdown theme={plainTuiTheme} text={text} columns={60} />);
    expect((lastFrame() ?? "").split("\n").map((row) => row.trimEnd())).toEqual(
      ["Words.", "", "One", "1. first", "2. second", "", "Two", "┌───┬───┐", "│ a │ b │", "├───┼───┤", "│ c │ d │", "└───┴───┘", "", "more words"]);
    unmount();
  });

  it("the words after 9 and after 10 begin in one column", () => {
    const { lastFrame, unmount } = render(<Markdown theme={plainTuiTheme} text={"9. nine\n10. ten"} columns={60} />);
    expect((lastFrame() ?? "").split("\n")).toEqual(["9. nine", "10. ten"]);
    unmount();
  });

  it("strikes out what no longer counts, without its signs", () => {
    const { lastFrame, unmount } = render(<Markdown theme={plainTuiTheme} text={"~~old~~ new, ~/a and ~/b"} columns={60} />);
    expect((lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "")).toBe("old new, ~/a and ~/b");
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
    expect(frameOf("[[a](b) []( [c]() ![](d) ***e** `f`")).toContain("[a (b) []( [c]()\nPicture: d\n*e f");
  });
});

describe("Markdown tabs (Ink measures a raw tab as 0 cells)", () => {
  it("expands tab-indented code lines", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"```py\nif x:\n\treturn 1\n```"} columns={40} />
    );
    const frame = (lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/g, "");
    expect(frame).not.toContain("\t");
    expect(frame).toContain("    return 1");
    unmount();
  });

  it("expands a tab in prose to the next tab stop", () => {
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={"ab\tcd"} columns={40} />);
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("\t");
    expect(frame).toContain("ab  cd");
    unmount();
  });
});

describe("Markdown blocks (diff gutter, nested quote, indented fence, dumb terminal, wrap)", () => {
  it("shows no 0 line numbers in a diff fence that has no @@ hunk", () => {
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={"```diff\n- old\n+ new\n```"} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("- old");
    expect(frame).not.toMatch(/\b0\b/);
    unmount();
  });

  it("sets a nested blockquote in once more per level, without its markers", () => {
    const rowOf = (text: string): string => {
      const { lastFrame, unmount } = render(<Markdown theme={plainTuiTheme} text={text} columns={80} />);
      const row = (lastFrame() ?? "").split("\n").find((line) => line.includes("quoted")) ?? "";
      unmount();
      return row;
    };
    const once = rowOf("> quoted");
    const twice = rowOf("> > quoted");
    expect(twice).not.toContain(">");
    expect(twice.indexOf("quoted")).toBeGreaterThan(once.indexOf("quoted"));
  });

  it("paints an indented fence's lines without the opener's indent", () => {
    const codeRow = (text: string): string => {
      const { lastFrame, unmount } = render(<Markdown theme={plainTuiTheme} text={text} columns={80} />);
      const row = (lastFrame() ?? "").split("\n").find((line) => line.includes("code")) ?? "";
      unmount();
      return row;
    };
    expect(codeRow("- item\n  ```\n  code\n  ```")).toBe(codeRow("- item\n```\ncode\n```"));
  });

  it("emits no OSC-8 sequence when TERM is dumb", () => {
    vi.stubEnv("TERM", "dumb");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={"see [l](https://e.x) now"} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("\u001B]8");
    expect(frame).toContain("(https://e.x)");
    unmount();
  });

  it("starts no wrapped prose row with the break space", () => {
    const text = "lorem ipsum dolor sit amet ".repeat(10).trim();
    const { lastFrame, unmount } = render(
      <Box width={26}>
        <Markdown theme={defaultTuiTheme} text={text} columns={26} />
      </Box>
    );
    const rows = (lastFrame() ?? "").split("\n").filter((r) => r.trim().length > 0);
    expect(rows.length).toBeGreaterThan(3);
    for (const row of rows) expect(row.startsWith(" ")).toBe(false);
    unmount();
  });
});

describe("Markdown: native terminal Mermaid diagram rendering", () => {
  it("renders ```mermaid flowcharts as BMP box-drawing diagrams inside CodeCard", () => {
    const src = ["```mermaid", "flowchart LR", "  A[Client] --> B[API]", "  B --> C[DB]", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={src} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Mermaid · flowchart LR");
    expect(frame).toContain("Client");
    expect(frame).toContain("API");
    expect(frame).toContain("DB");
    expect(frame).toContain("►");
    unmount();
  });

  it("falls back cleanly to syntax-highlighted source for unsupported Mermaid diagrams", () => {
    const src = ["```mermaid", "pie title Share", '  "A" : 60', '  "B" : 40', "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={src} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Mermaid");
    expect(frame).toContain("pie title Share");
    unmount();
  });
});
