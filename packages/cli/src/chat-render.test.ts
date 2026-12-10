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
