import { describe, expect, it } from "vitest";
import { summarizeToolResult } from "./tool-result-summary.js";

describe("summarizeToolResult", () => {
  it("find/glob → N files (from paths array or count)", () => {
    expect(summarizeToolResult("find_files", { count: 9, paths: Array(9).fill("x") })).toBe("9 files");
    expect(summarizeToolResult("glob", ["a", "b"])).toBe("2 files");
    expect(summarizeToolResult("find_files", { paths: ["only.ts"] })).toBe("1 file");
  });

  it("grep/search → N matches (with files when present)", () => {
    expect(summarizeToolResult("grep", { matches: Array(5).fill(0), fileCount: 2 })).toBe("5 matches in 2 files");
    expect(summarizeToolResult("file_search", { count: 1 })).toBe("1 match");
  });

  it("read → N lines (from string content or a lines field)", () => {
    expect(summarizeToolResult("read_file", "a\nb\nc")).toBe("3 lines");
    expect(summarizeToolResult("file_read", { content: "one\ntwo" })).toBe("2 lines");
    expect(summarizeToolResult("read_file", { lines: 214 })).toBe("214 lines");
  });

  it("shell → exit code + short first stdout line", () => {
    expect(summarizeToolResult("terminal_exec", { exitCode: 0, stdout: "Build complete\nmore" })).toBe("exit 0 · Build complete");
    expect(summarizeToolResult("bash", { exitCode: 1 })).toBe("exit 1");
    expect(summarizeToolResult("terminal_exec", { exitCode: 7, stderr: "failed" }, false)).toBe("exit 7");
    expect(summarizeToolResult("terminal_exec", { exitCode: 0 }, false)).toBe("failed");
  });

  it("a write the tool refused says it wrote nothing, with the reason", () => {
    expect(summarizeToolResult("file_write", { path: "notes.txt", ok: false, error: "Not applied: notes.txt changed since you approved this edit" }))
      .toBe("not written · Not applied: notes.txt changed since you approved this edit");
    expect(summarizeToolResult("file_write", { path: "cfg.txt", ok: false })).toBe("not written");
  });

  it("write → wrote <path>", () => {
    expect(summarizeToolResult("file_write", { path: "src/api.ts" })).toBe("wrote src/api.ts");
    expect(summarizeToolResult("write_file", { ok: true })).toBe("written");
  });

  it("web_search → N results", () => {
    expect(summarizeToolResult("web_search", { results: Array(7).fill(0) })).toBe("7 results");
  });

  it("browser evidence summaries expose completeness instead of generic items", () => {
    expect(summarizeToolResult("browser_dom_query", {
      rows: Array(20).fill({}),
      matchedRows: 90,
      returnedRows: 20,
      complete: false,
    })).toBe("20/90 rows · partial");
    expect(summarizeToolResult("browser_dom_query", {
      returnedRows: 3,
      matchedRows: 3,
      complete: true,
    })).toBe("3 rows · complete");
    expect(summarizeToolResult("browser_table_aggregate", {
      rowsScanned: 308,
      pagesScanned: 4,
      complete: true,
    })).toBe("308 rows · 4 pages · complete");
  });

  it("generic MCP array / count object → N items, never raw JSON", () => {
    expect(summarizeToolResult("whatsapp__list_chats", [1, 2, 3])).toBe("3 items");
    expect(summarizeToolResult("some_mcp_tool", { data: [1, 2] })).toBe("2 items");
    const summary = summarizeToolResult("mystery_tool", { foo: "bar", nested: { a: 1 } });
    expect(summary).toBe("done");
    expect(summary).not.toContain("{");
  });

  it("object with a human message field → that message (not JSON)", () => {
    expect(summarizeToolResult("thing", { message: "queued the task" })).toBe("queued the task");
  });

  it("failed result → 'failed' (the card renders the error separately)", () => {
    expect(summarizeToolResult("find_files", { count: 9 }, false)).toBe("failed");
  });

  it("strips an MCP server prefix when matching the family", () => {
    expect(summarizeToolResult("ripgrep__grep", { matches: [0, 0] })).toBe("2 matches");
  });

  it("string content → short first line; empty → done; unknown scalar → undefined", () => {
    expect(summarizeToolResult("x", "hello world\nsecond")).toBe("hello world");
    expect(summarizeToolResult("x", "   ")).toBe("done");
    expect(summarizeToolResult("x", 42)).toBeUndefined();
  });

  it("read → a final newline ends the last line instead of starting another", () => {
    expect(summarizeToolResult("file_read", { content: "hello\n" })).toBe("1 line");
    expect(summarizeToolResult("file_read", "a\nb\n")).toBe("2 lines");
    expect(summarizeToolResult("file_read", { content: "a\n\n" })).toBe("2 lines");
    expect(summarizeToolResult("file_read", { content: "a\n", startLine: 1, endLine: 2 })).toBe("2 lines");
  });
});

describe("summarizeToolResult for content-level failures and MCP text", () => {
  it("a content {ok:false, error} result says it failed and why, never 'done'", () => {
    expect(summarizeToolResult("edit_file", { ok: false, path: "math.js", error: "edit 1: oldString not found" }))
      .toBe("failed · edit 1: oldString not found");
    expect(summarizeToolResult("file_delete", { ok: false, error: "sub is a non-empty directory." }))
      .toBe("failed · sub is a non-empty directory.");
    expect(summarizeToolResult("web_fetch", { ok: false, error: "Refusing a non-public web destination" }))
      .toBe("failed · Refusing a non-public web destination");
    expect(summarizeToolResult("mystery_tool", { ok: false })).toBe("failed");
    expect(summarizeToolResult("mystery_tool", { ok: false, message: "quota exhausted" })).toBe("failed · quota exhausted");
  });

  it("keeps the write family's 'not written' copy", () => {
    expect(summarizeToolResult("file_write", { ok: false, error: "changed since approval" })).toBe("not written · changed since approval");
  });

  it("an MCP content array summarizes as its first text line", () => {
    expect(summarizeToolResult("adder__add", { content: [{ type: "text", text: "SUM=42 (adder-mcp)\nmore" }] })).toBe("SUM=42 (adder-mcp)");
  });
});

