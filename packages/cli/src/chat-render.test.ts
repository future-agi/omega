import { describe, expect, it } from "vitest";
import {
  renderMarkdown,
  renderInline,
  renderAssistant,
  renderCostCard,
  renderWeaveCard
} from "./chat-render.js";

const plain = { color: false } as const;

describe("renderMarkdown (plain mode — byte-stable, the test + pipe path)", () => {
  it("renders headings, bold/italic, lists, quotes, rules as clean text (no escape codes)", () => {
    const md = [
      "# Title",
      "## Sub",
      "",
      "Some **bold** and *italic* and `code` and a [link](https://x.y).",
      "",
      "- one",
      "- two",
      "",
      "1. first",
      "2. second",
      "",
      "> a quote",
      "",
      "---"
    ].join("\n");
    const out = renderMarkdown(md, plain);
    // No ANSI escapes in plain mode.
    expect(out).not.toMatch(/\x1b\[/);
    expect(out).toMatchInlineSnapshot(`
      "Title
      Sub

      Some bold and italic and code and a link (https://x.y).

      • one
      • two

      1. first
      2. second

      ▏ a quote

      ────────────────────────────────────────────────────────────"
    `);
  });

  it("renders a fenced code block with a frame and preserves code bytes exactly (plain)", () => {
    const md = ["```ts", "const x: number = 42 // hi", "```"].join("\n");
    const out = renderMarkdown(md, plain);
    expect(out).not.toMatch(/\x1b\[/);
    // The code line is preserved verbatim inside the frame.
    expect(out).toContain("const x: number = 42 // hi");
    expect(out.split("\n")[0]).toContain("ts");
    expect(out.split("\n")[0]!.startsWith("┌─")).toBe(true);
    expect(out.split("\n").at(-1)!.startsWith("└")).toBe(true);
  });

  it("is FAITHFUL: content is never altered, only presented (plain strips only the markers)", () => {
    expect(renderInline("**keep all words** and `the code`", false)).toBe("keep all words and the code");
    // an unterminated/odd construct does not throw and returns recognizable text
    expect(() => renderMarkdown("**oops unterminated and ```bad fence", plain)).not.toThrow();
    expect(renderMarkdown("plain line", plain)).toBe("plain line");
  });

  it("blank lines and paragraph structure are preserved", () => {
    expect(renderMarkdown("a\n\nb", plain)).toBe("a\n\nb");
  });
});

describe("stars of a product", () => {
  it.each(["2*3*4 = 24", "10 * 5 * 2 = 100", "2 ** 3 ** 2 = 512", "2**3**2 = 512", "area = w*h*d", "f(x)*g(x)*h(x)", "x**2 + y**2 = z**2", "2**n + 3**n", "files *.js,*.ts", "char *a,*b;", "f(*args, **kwargs)"])("keeps every one in %s", (text) => {
    expect(renderMarkdown(text, plain)).toBe(text);
  });

  it("still reads stars around words as emphasis", () => {
    expect(renderMarkdown("**a** * **b** and (*so*), *yes*", plain)).toBe("a * b and (so), yes");
    expect(renderMarkdown("3**种方法** and the 1**st** place, Hyper**T**ext", plain)).toBe("3种方法 and the 1st place, HyperText");
  });
});

describe("underscores in names", () => {
  it.each([
    "open my_file_name.py and __init__.py",
    "set MAX_RETRY_COUNT=3 in config_local_dev.json, or call __dirname",
    "[the_long_name](https://example.com/a_b_c)",
    "größe_in_cm and a__b",
  ])("keeps every one in %s", (text) => {
    const shown = renderMarkdown(text, plain).replace("the_long_name (https", "[the_long_name](https");
    expect(shown).toBe(text);
  });

  it("still reads underscores around words as emphasis", () => {
    expect(renderMarkdown("_really_ and __Very__ good, (_so_)", plain)).toBe("really and Very good, (so)");
  });
});

describe("an answer laid out for a chat", () => {
  const laidOut = { color: false, width: 110, laidOut: true } as const;
  const plan = "| Day | Workout |\n|---|---|\n| **Monday** | **Easy run:** 20–30 minutes at a conversational pace |\n| **Wednesday** | **Intervals:** 5-minute warm-up, then 6 × 1 minute brisk running / 2 minutes easy walking or jogging, followed by a cool-down |";

  it("draws a table in columns, with its bold words whole", () => {
    expect(renderMarkdown(`Here it is:\n\n${plan}\n\nGood luck.`, laidOut).split("\n")).toEqual([
      "Here it is:",
      "",
      "Day      │Workout",
      `─────────┼${"─".repeat(98)}`,
      "Monday   │Easy run: 20–30 minutes at a conversational pace",
      "Wednesday│Intervals: 5-minute warm-up, then 6 × 1 minute brisk running / 2 minutes easy walking or jogging,",
      "         │followed by a cool-down",
      "",
      "Good luck.",
    ]);
    const colored = renderMarkdown(plan, { ...laidOut, color: true });
    expect(colored).toContain("\u001b[1mWednesday\u001b[0m");
    expect(colored.replace(/\u001b\[[0-9;]*m/gu, "")).toBe(renderMarkdown(plan, laidOut));
  });

  it("reads a formula, but not in code", () => {
    const text = "Calculate:\n\\[\n\\frac{2+4+6}{3}=4\n\\]\n- for \\(2, 4, 6\\) it is **\\(4\\)**\n```tex\n\\[x\\]\n```";
    const shown = renderMarkdown(text, laidOut).split("\n");
    expect(shown.slice(0, 3)).toEqual(["Calculate:", "  (2 + 4 + 6) / 3 = 4", "• for 2, 4, 6 it is 4"]);
    expect(shown.join("\n")).toContain("\\[x\\]");
  });

  it("is as before without it", () => {
    expect(renderMarkdown(plan, plain)).toContain("| Monday | Easy run: 20–30 minutes at a conversational pace |");
    expect(renderMarkdown("\\(x\\)", plain)).toBe("\\(x\\)");
  });
});

describe("renderMarkdown (color mode)", () => {
  it("emits ANSI escapes for styled spans but keeps the literal text intact", () => {
    const out = renderMarkdown("# H\n**b** `c`", { color: true });
    expect(out).toMatch(/\x1b\[/); // has escapes
    // The visible text survives (strip escapes → the words are all there).
    const stripped = out.replace(/\x1b\[[0-9;]*m/g, "");
    expect(stripped).toContain("H");
    expect(stripped).toContain("b");
    expect(stripped).toContain("c");
  });

  it("NO_COLOR-style (color:false) and color:true render the SAME stripped text (presentation-only)", () => {
    const md = "## Heading\n\nsome **bold**, a `span`, and:\n- item\n\n```py\ndef f():\n    return 1\n```";
    const colored = renderMarkdown(md, { color: true }).replace(/\x1b\[[0-9;]*m/g, "");
    const plainOut = renderMarkdown(md, plain);
    expect(colored).toBe(plainOut);
  });

  it("syntax-highlights known keywords/strings/comments in a code block (color)", () => {
    const out = renderMarkdown('```ts\nconst s = "hi" // note\n```', { color: true });
    expect(out).toMatch(/\x1b\[/);
    // stripped, the code is exact
    expect(out.replace(/\x1b\[[0-9;]*m/g, "")).toContain('const s = "hi" // note');
  });
});

describe("cards", () => {
  it("renderCostCard summarizes tokens + optional cost (plain)", () => {
    expect(renderCostCard({ inputTokens: 2140, outputTokens: 380 }, { color: false })).toBe(
      "· 2140 tok in · 380 out"
    );
    expect(
      renderCostCard({ inputTokens: 100, outputTokens: 20 }, { color: false, turnCostUsd: 0.011, sessionCostUsd: 0.04 })
    ).toBe("· 100 tok in · 20 out · ~$0.011 · session ~$0.04");
  });

  it("renderWeaveCard labels each governed event and never hides it (plain)", () => {
    expect(renderWeaveCard("recall", 'recalled: "tests live in test/"', { color: false, action: "why" })).toBe(
      '↺ recalled: "tests live in test/" [why]'
    );
    expect(renderWeaveCard("learned", 'applied: "ISO dates"', { color: false, action: "rollback" })).toBe(
      '✎ applied: "ISO dates" [rollback]'
    );
    expect(renderWeaveCard("recovery", "recovered after 2 retries", { color: false })).toBe(
      "↻ recovered after 2 retries"
    );
  });
});

describe("renderAssistant", () => {
  it("is the canonical entry point and equals renderMarkdown", () => {
    const md = "**hi** there";
    expect(renderAssistant(md, plain)).toBe(renderMarkdown(md, plain));
  });
});
