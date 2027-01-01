import { describe, expect, it } from "vitest";
import {
  isCompleteJsonDocument,
  isIncompleteJsonDocument,
  splitStreamForRender,
  holdIncompleteInlineLinks,
  splitFrozenMarkdownBlocks,
} from "./stream-format.js";

describe("splitStreamForRender (fence-safe streaming)", () => {
  it("returns all-stable when there is no fence", () => {
    expect(splitStreamForRender("hello **world**")).toEqual({ stable: "hello **world**", pending: "" });
  });

  it("holds an OPEN fence as pending, with the preceding prose stable", () => {
    const text = "Here is the fix:\n```ts\nconst x = 1";
    const { stable, pending } = splitStreamForRender(text);
    expect(stable).toBe("Here is the fix:");
    expect(pending).toBe("```ts\nconst x = 1");
  });

  it("returns all-stable once the fence CLOSES", () => {
    const text = "Here is the fix:\n```ts\nconst x = 1\n```";
    expect(splitStreamForRender(text)).toEqual({ stable: text, pending: "" });
  });

  it("handles multiple closed fences then an open one", () => {
    const text = "```js\na\n```\nmid\n```py\nb";
    const { stable, pending } = splitStreamForRender(text);
    expect(stable).toBe("```js\na\n```\nmid");
    expect(pending).toBe("```py\nb");
  });

  it("treats ~~~ fences the same", () => {
    const { pending } = splitStreamForRender("text\n~~~\ncode");
    expect(pending).toBe("~~~\ncode");
  });

  it("does not treat inline `code` or indented text as a fence", () => {
    expect(splitStreamForRender("use `npm i` then run").pending).toBe("");
  });

  it("empty input is empty", () => {
    expect(splitStreamForRender("")).toEqual({ stable: "", pending: "" });
  });
});

describe("splitStreamForRender (W2-14 — table holdback)", () => {
  it("holds a confirmed OPEN table (header+delimiter+rows, nothing after) as pending", () => {
    const text = "Results:\n| Name | Role |\n|------|------|\n| Ada  | eng  |";
    const { stable, pending } = splitStreamForRender(text);
    expect(stable).toBe("Results:");
    expect(pending).toBe("| Name | Role |\n|------|------|\n| Ada  | eng  |");
  });

  it("snaps the table stable once a blank line closes the block", () => {
    const text = "Results:\n| Name | Role |\n|------|------|\n| Ada  | eng  |\n\nDone.";
    expect(splitStreamForRender(text)).toEqual({ stable: text, pending: "" });
  });

  it("treats ONE trailing newline as 'next row not started', not as the closing blank line", () => {
    const text = "intro\n| a | b |\n|---|---|\n| 1 | 2 |\n";
    const { stable, pending } = splitStreamForRender(text);
    expect(stable).toBe("intro");
    expect(pending).toBe("| a | b |\n|---|---|\n| 1 | 2 |\n");
  });

  it("a trailing newline PLUS a blank line closes the block (stable)", () => {
    const text = "intro\n| a | b |\n|---|---|\n| 1 | 2 |\n\n";
    expect(splitStreamForRender(text).pending).toBe("");
  });

  it("holds a lone trailing |-led line as a potential header", () => {
    const { stable, pending } = splitStreamForRender("prose first\n| Name | Role |");
    expect(stable).toBe("prose first");
    expect(pending).toBe("| Name | Role |");
  });

  it("releases a pipe-containing prose line that does not start with a pipe", () => {
    const text = "either 3 | 4 works";
    expect(splitStreamForRender(text)).toEqual({ stable: text, pending: "" });
  });

  it("holds header + a delimiter row still being composed (`|---|:`)", () => {
    const { stable, pending } = splitStreamForRender("intro\n| a | b |\n|---|:");
    expect(stable).toBe("intro");
    expect(pending).toBe("| a | b |\n|---|:");
  });

  it("two plain rows with no delimiter: only the LAST rides as a potential header", () => {
    const { stable, pending } = splitStreamForRender("| a | b |\n| c | d |");
    expect(stable).toBe("| a | b |");
    expect(pending).toBe("| c | d |");
  });

  it("an open FENCE takes precedence over table holdback", () => {
    const { stable, pending } = splitStreamForRender("text\n```\n| a | b |\n|---|---|");
    expect(stable).toBe("text");
    expect(pending).toBe("```\n| a | b |\n|---|---|");
  });

  it("table-shaped lines inside a CLOSED fence are stable (the fence closer breaks the run)", () => {
    const text = "```\n| a | b |\n|---|---|\n```";
    expect(splitStreamForRender(text)).toEqual({ stable: text, pending: "" });
  });
});

describe("splitStreamForRender (W2-14 — ```md wrapper unwrap)", () => {
  it("unwraps a streaming ```md wrapper so the answer renders as markdown, not one dim block", () => {
    const { stable, pending } = splitStreamForRender("```md\n# Title\nprose here\n");
    expect(stable).toBe("# Title\nprose here\n");
    expect(pending).toBe("");
  });

  it("unwraps the closed wrapper too (stable end-state)", () => {
    const { stable, pending } = splitStreamForRender("```markdown\n# Title\nbody\n```");
    expect(stable).toBe("# Title\nbody");
    expect(pending).toBe("");
  });

  it("still holds an inner open fence after unwrapping the wrapper", () => {
    const { stable, pending } = splitStreamForRender("```md\nintro\n```ts\nconst x = 1");
    expect(stable).toBe("intro");
    expect(pending).toBe("```ts\nconst x = 1");
  });

  it("a non-md fence opener is NOT unwrapped (normal fence holdback applies)", () => {
    const { pending } = splitStreamForRender("```ts\nconst x = 1");
    expect(pending).toBe("```ts\nconst x = 1");
  });
});

describe("splitStreamForRender (bare JSON holdback)", () => {
  it("holds an incomplete whole-message JSON object as pending", () => {
    const text = '{\n  "name": "omega"';
    expect(splitStreamForRender(text)).toEqual({ stable: "", pending: text });
  });

  it("holds an incomplete whole-message JSON array as pending", () => {
    const text = "[\n  1,";
    expect(splitStreamForRender(text)).toEqual({ stable: "", pending: text });
  });

  it("releases a complete JSON document as stable", () => {
    const text = '{\n  "name": "omega"\n}';
    expect(splitStreamForRender(text)).toEqual({ stable: text, pending: "" });
  });

  it("does not hold JSON that follows prose", () => {
    const text = 'here is the payload:\n{\n  "a": 1';
    expect(splitStreamForRender(text)).toEqual({ stable: text, pending: "" });
  });

  it("an open fence still takes precedence over JSON holdback", () => {
    const { stable, pending } = splitStreamForRender("```json\n{\n  \"a\": 1");
    expect(stable).toBe("");
    expect(pending).toBe("```json\n{\n  \"a\": 1");
  });

  it("holds a single-line incomplete object (no newlines yet)", () => {
    const text = '{"name": "ome';
    expect(isIncompleteJsonDocument(text)).toBe(true);
    expect(splitStreamForRender(text)).toEqual({ stable: "", pending: text });
  });

  it("releases a single-line complete object without waiting for a trailing newline", () => {
    const text = '{"name":"omega"}';
    expect(isCompleteJsonDocument(text)).toBe(true);
    expect(isIncompleteJsonDocument(text)).toBe(false);
    expect(splitStreamForRender(text)).toEqual({ stable: text, pending: "" });
  });

  it("holds JSON whose string values contain pipes (would otherwise flicker as a table)", () => {
    const text = '{\n  "pipe": "a | b"';
    expect(splitStreamForRender(text)).toEqual({ stable: "", pending: text });
  });

  it("isIncompleteJsonDocument is false for prose and for complete documents", () => {
    expect(isIncompleteJsonDocument("hello")).toBe(false);
    expect(isIncompleteJsonDocument('{"ok":true}')).toBe(false);
    expect(isIncompleteJsonDocument("")).toBe(false);
    expect(isIncompleteJsonDocument("{")).toBe(true);
  });
});

describe("a leading [ or { is JSON only while the text can still become JSON", () => {
  // Measured: any answer starting with `[` or `{` that did not parse was treated as an incomplete
  // JSON document, so a citation list (`[1] …`) or a leading markdown link was never painted — only a
  // cursor for the whole turn.
  it("prose that merely starts with a bracket is not a JSON document", () => {
    for (const text of [
      "[1] Smith et al., 2020. Attention is all you need.",
      "[1] first source\n[2] second source\n",
      "[the docs](https://example.com/docs) explain the retry policy",
      "{placeholder} is filled in at runtime",
      "[x] done\n[ ] todo",
      '{"a": 1} and then prose after the object',
    ]) {
      expect(isIncompleteJsonDocument(text), text).toBe(false);
      expect(isCompleteJsonDocument(text), text).toBe(false);
      expect(splitStreamForRender(text).stable.length, text).toBeGreaterThan(0);
    }
  });

  it("a real JSON prefix still holds, whatever token it stopped inside", () => {
    for (const text of [
      "{",
      "[",
      '{"a": 1, "b": [tr',
      '[1, 2',
      '[\n  {"id": 1, "name": "a \\"quoted\\" b',
      '{"n": -1.5e',
      '{"u": "\\u00',
      '{"key"',
      '[{"a": null}, ',
    ]) {
      expect(isIncompleteJsonDocument(text), text).toBe(true);
      expect(isCompleteJsonDocument(text), text).toBe(false);
    }
  });

  it("agrees with JSON.parse on complete documents", () => {
    for (const text of ['{"ok":true}', "[1, 2.5, -3e2, true, false, null]", '  {"a": {"b": ["c"]}}  ', "[]", "{}"]) {
      expect(isCompleteJsonDocument(text), text).toBe(true);
      expect(isIncompleteJsonDocument(text), text).toBe(false);
    }
    for (const text of ["[01]", '{"a": tru}', "[1,]", '{"a" 1}']) {
      expect(isCompleteJsonDocument(text), text).toBe(false);
      expect(isIncompleteJsonDocument(text), text).toBe(false);
    }
  });
});

describe("incomplete inline Markdown link destination holdback", () => {
  it("renders [label] cleanly while withholding partial (https://... destination on trailing line", () => {
    expect(holdIncompleteInlineLinks("See [the guide](https://example.com/docs/v2")).toEqual({
      visible: "See [the guide]",
      held: "(https://example.com/docs/v2",
    });
    expect(splitStreamForRender("Intro line.\nSee [the guide](https://example.com/docs")).toEqual({
      stable: "Intro line.\nSee [the guide]",
      pending: "(https://example.com/docs",
    });
  });

  it("releases the full link as stable once the closing parenthesis arrives", () => {
    const complete = "See [the guide](https://example.com/docs/v2) now";
    expect(holdIncompleteInlineLinks(complete)).toEqual({ visible: complete, held: "" });
    expect(splitStreamForRender(complete)).toEqual({ stable: complete, pending: "" });
  });

  it("preserves earlier closed links on the same line, nested parens, and inline code spans", () => {
    expect(
      holdIncompleteInlineLinks("Read [one](https://a.test/f_(x)) and [two](https://b.test/in-prog"),
    ).toEqual({
      visible: "Read [one](https://a.test/f_(x)) and [two]",
      held: "(https://b.test/in-prog",
    });
    const codeSpan = "Use `[label](https://not-a-link` literally";
    expect(holdIncompleteInlineLinks(codeSpan)).toEqual({ visible: codeSpan, held: "" });
  });
});

describe("splitFrozenMarkdownBlocks (O(tail) streaming memoization)", () => {
  it("partitions finalized blocks from the mutable trailing block while keeping frozen strings stable", () => {
    const part1 = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph";
    const s1 = splitFrozenMarkdownBlocks(part1);
    expect(s1.frozen.map((b) => b.text)).toEqual(["First paragraph.", "Second paragraph."]);
    expect(s1.tail).toBe("Third paragraph");

    const part2 = `${part1} with more streamed words`;
    const s2 = splitFrozenMarkdownBlocks(part2);
    expect(s2.frozen.map((b) => b.text)).toEqual(s1.frozen.map((b) => b.text));
    expect(s2.tail).toBe("Third paragraph with more streamed words");
  });

  it("never splits inside an open code fence or open block math", () => {
    const openFence = "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;";
    const sf = splitFrozenMarkdownBlocks(openFence);
    expect(sf.frozen).toEqual([]);
    expect(sf.tail).toBe(openFence);

    const openMath = "Formula:\n\n$$\na^2\n\n+ b^2";
    const sm = splitFrozenMarkdownBlocks(openMath);
    expect(sm.frozen.map((b) => b.text)).toEqual(["Formula:"]);
    expect(sm.tail).toBe("$$\na^2\n\n+ b^2");
  });
});
