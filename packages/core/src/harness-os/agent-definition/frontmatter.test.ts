import { describe, expect, it } from "vitest";

import { expectGrowthWithLength } from "../../growth-with-length.fixture.js";
import { AgentDefinitionError } from "./errors.js";
import { parseFrontmatterYaml, splitFrontmatter } from "./frontmatter.js";

function failure(fn: () => unknown): AgentDefinitionError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AgentDefinitionError);
    return error as AgentDefinitionError;
  }
  throw new Error("expected AgentDefinitionError");
}
const lineOf = (e: AgentDefinitionError): unknown => e.line;

describe("splitFrontmatter", () => {
  it("peels the fenced block off, tolerating leading blank lines and CRLF; the body is everything after", () => {
    const split = splitFrontmatter("\r\n\r\n---\r\nname: a\r\n---\r\nBody line 1\r\nBody line 2");
    expect(split.frontmatter).toBe("name: a");
    expect(split.frontmatterStartLine).toBe(4);
    expect(split.body).toBe("Body line 1\nBody line 2");
  });

  it("a second --- inside the body stays in the body", () => {
    expect(splitFrontmatter("---\na: 1\n---\ntext\n---\nmore").body).toBe("text\n---\nmore");
  });

  it("refuses a file that does not open with a fence, or never closes it, naming the line", () => {
    const noFence = failure(() => splitFrontmatter("name: a\n---\nbody"));
    expect(noFence.code).toBe("missing_frontmatter");
    expect(lineOf(noFence)).toBe(1);
    expect(failure(() => splitFrontmatter("")).code).toBe("missing_frontmatter");
    const unclosed = failure(() => splitFrontmatter("\n---\nname: a\nbody"));
    expect(unclosed.code).toBe("missing_frontmatter");
    expect(lineOf(unclosed)).toBe(2);
  });
});

describe("parseFrontmatterYaml scalars", () => {
  it("parses plain, quoted, numeric, boolean and null scalars", () => {
    expect(parseFrontmatterYaml([
      "plain: hello world",
      "dq: \"a \\\"quoted\\\" \\n line\"",
      "sq: 'it''s'",
      "int: 42",
      "neg: -3",
      "float: 0.25",
      "t: true",
      "f: false",
      "n: null",
      "tilde: ~",
      "empty:",
      "version: 1.2.3",
      "url: http://x.test:8080/p",
      "hash: \"a # b\"",
      "trailing: value # a comment"
    ].join("\n"))).toEqual({
      plain: "hello world", dq: 'a "quoted" \n line', sq: "it's", int: 42, neg: -3, float: 0.25, t: true, f: false, n: null,
      tilde: null, empty: null, version: "1.2.3", url: "http://x.test:8080/p", hash: "a # b", trailing: "value"
    });
  });

  it("an empty or comment-only block is an empty object", () => {
    expect(parseFrontmatterYaml("")).toEqual({});
    expect(parseFrontmatterYaml("# nothing\n\n   \n")).toEqual({});
  });

  it("a double-quoted string that is not valid JSON escapes falls back to its raw inner text", () => {
    expect(parseFrontmatterYaml('k: "bad \\q escape"')).toEqual({ k: "bad \\q escape" });
  });
});

describe("parseFrontmatterYaml collections", () => {
  it("block lists, inline lists and nested block maps", () => {
    expect(parseFrontmatterYaml([
      "tools:",
      "  - read",
      "  - write",
      "inline: [a, 'b, c', 3, true, null]",
      "none: []",
      "budget:",
      "  perTask:",
      "    maxCostUsd: 1.5",
      "    maxTokens: 1000",
      "  monthly: {maxCostUsd: 20, label: \"x, y\"}",
      "emptyMap: {}"
    ].join("\n"))).toEqual({
      tools: ["read", "write"],
      inline: ["a", "b, c", 3, true, null],
      none: [],
      budget: { perTask: { maxCostUsd: 1.5, maxTokens: 1000 }, monthly: { maxCostUsd: 20, label: "x, y" } },
      emptyMap: {}
    });
  });

  it("a list of maps, with the first key on the dash line and a dash with a nested block", () => {
    expect(parseFrontmatterYaml([
      "channels:",
      "  - id: c1",
      "    kind: email",
      "  - id: c2",
      "    kind: slack",
      "mixed:",
      "  -",
      "    a: 1",
      "  - ",
      "  - 'quoted: not a key'",
      "  - [1, 2]",
      "  - {k: v}"
    ].join("\n"))).toEqual({
      channels: [{ id: "c1", kind: "email" }, { id: "c2", kind: "slack" }],
      mixed: [{ a: 1 }, null, "quoted: not a key", [1, 2], { k: "v" }]
    });
  });

  it("nested inline structures keep their depth and honour quotes around separators", () => {
    expect(parseFrontmatterYaml("k: [[1, 2], {a: [3, 4]}, \"x]\"]")).toEqual({ k: [[1, 2], { a: [3, 4] }, "x]"] });
  });
});

describe("parseFrontmatterYaml refuses what it does not understand, with the absolute line", () => {
  it.each([
    ["a tab in the indentation", "a:\n\tb: 1", 2],
    ["a top-level list", "- a\n- b", 1],
    ["a line that is not key: value", "just text", 1],
    ["inconsistent indentation", "a: 1\n  b: 2", 2],
    ["an unterminated double quote", 'a: "oops', 1],
    ["an unterminated single quote", "a: 'oops", 1],
    ["an unterminated inline array", "a: [1, 2", 1],
    ["an unterminated inline map", "a: {k: v", 1],
    ["an inline map entry without a key", "a: {nokey}", 1],
    ["unbalanced flow nesting", "a: [1, [2]", 1],
    ["a quote left open inside a flow value", "a: [1, 'x]", 1]
  ])("%s", (_name, text, line) => {
    const error = failure(() => parseFrontmatterYaml(text, 1));
    expect(error.code).toBe("malformed_yaml");
    expect(lineOf(error)).toBe(line);
  });

  it("reported lines are absolute within the file: startLine offsets them", () => {
    expect(lineOf(failure(() => parseFrontmatterYaml("a: 1\nb: [oops", 10)))).toBe(11);
  });
});

describe("long front matter lines", () => {
  it("reads a value with many blanks inside in time that grows with its length", async () => {
    await expectGrowthWithLength((size) => {
      const value = `a${" ".repeat(size)}b`;
      expect(parseFrontmatterYaml(`name: ${value} \t`)).toEqual({ name: value });
    }, 4_000);
  }, 30_000);
});
