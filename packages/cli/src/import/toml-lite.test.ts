import { describe, expect, it } from "vitest";
import { coerceScalar, parseTomlLite, splitDottedKey, tomlString, tomlTableAt } from "./toml-lite.js";

describe("parseTomlLite — scalars + comments", () => {
  it("parses strings, numbers, booleans, and strips comments", () => {
    const table = parseTomlLite(
      [
        "# a leading comment",
        'model = "gpt-5-codex"   # trailing comment',
        "model_provider = 'openai'",
        "temperature = 0.7",
        "max_tokens = 4_000",
        "enabled = true",
        "disabled = false",
        ""
      ].join("\n")
    );
    expect(table.model).toBe("gpt-5-codex");
    expect(table.model_provider).toBe("openai");
    expect(table.temperature).toBe(0.7);
    expect(table.max_tokens).toBe(4000);
    expect(table.enabled).toBe(true);
    expect(table.disabled).toBe(false);
  });

  it("keeps a `#` that lives inside a quoted string", () => {
    const table = parseTomlLite('token = "abc#not-a-comment"');
    expect(table.token).toBe("abc#not-a-comment");
  });

  it("handles basic-string escapes and literal strings verbatim", () => {
    const table = parseTomlLite(['a = "line1\\nline2\\ttab"', "b = 'raw\\nnot-escaped'"].join("\n"));
    expect(table.a).toBe("line1\nline2\ttab");
    expect(table.b).toBe("raw\\nnot-escaped");
  });

  it("parses hex/octal/binary integers with underscores", () => {
    expect(coerceScalar("0xFF")).toBe(255);
    expect(coerceScalar("0o17")).toBe(15);
    expect(coerceScalar("0b1010")).toBe(10);
    expect(coerceScalar("1_000_000")).toBe(1_000_000);
    expect(coerceScalar("-42")).toBe(-42);
    expect(coerceScalar("3.14e2")).toBe(314);
    // A non-numeric bare token falls back to a string (dates, unknown keywords).
    expect(coerceScalar("2026-07-28")).toBe("2026-07-28");
  });
});

describe("parseTomlLite — tables + arrays", () => {
  it("parses nested tables via dotted headers and reads scalars under them", () => {
    const table = parseTomlLite(
      [
        "[mcp_servers.github]",
        'command = "npx"',
        'args = ["-y", "@modelcontextprotocol/server-github"]',
        "",
        "[mcp_servers.docs]",
        'command = "docs-server"'
      ].join("\n")
    );
    const github = tomlTableAt(table, "mcp_servers.github");
    expect(github?.command).toBe("npx");
    expect(github?.args).toEqual(["-y", "@modelcontextprotocol/server-github"]);
    expect(tomlString(table, "mcp_servers.docs.command")).toBe("docs-server");
  });

  it("parses an inline table (env = { … }) and a subtable env", () => {
    const inline = parseTomlLite(['[mcp_servers.gh]', 'command = "gh-mcp"', 'env = { GH_TOKEN = "secret-value", REGION = "us" }'].join("\n"));
    const env = tomlTableAt(inline, "mcp_servers.gh.env");
    expect(env).toEqual({ GH_TOKEN: "secret-value", REGION: "us" });

    const subtable = parseTomlLite(
      ["[mcp_servers.gh]", 'command = "gh-mcp"', "[mcp_servers.gh.env]", 'GH_TOKEN = "secret-value"'].join("\n")
    );
    expect(tomlString(subtable, "mcp_servers.gh.env.GH_TOKEN")).toBe("secret-value");
  });

  it("parses a multi-line array of strings with inner comments", () => {
    const table = parseTomlLite(
      ["args = [", '  "-y",  # first', '  "server-name",', "]"].join("\n")
    );
    expect(table.args).toEqual(["-y", "server-name"]);
  });

  it("parses array-of-tables headers", () => {
    const table = parseTomlLite(["[[servers]]", 'name = "a"', "[[servers]]", 'name = "b"'].join("\n"));
    expect(Array.isArray(table.servers)).toBe(true);
    expect((table.servers as { name: string }[]).map((s) => s.name)).toEqual(["a", "b"]);
  });

  it("is tolerant of a malformed line rather than throwing", () => {
    const table = parseTomlLite(["this line has no equals", 'model = "kept"'].join("\n"));
    expect(table.model).toBe("kept");
  });
});

describe("splitDottedKey", () => {
  it("splits plain dotted keys", () => {
    expect(splitDottedKey("a.b.c")).toEqual(["a", "b", "c"]);
  });
  it("keeps a quoted segment that contains a dot", () => {
    expect(splitDottedKey('a."b.c".d')).toEqual(["a", "b.c", "d"]);
  });
});
