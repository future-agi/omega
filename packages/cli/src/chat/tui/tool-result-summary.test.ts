import { statusToolCardDetail } from "../status-tool-card-summary.js";
import { describe, expect, it } from "vitest";
import { shellTerminationLabel, summarizeToolResult } from "./tool-result-summary.js";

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
    expect(summarizeToolResult("terminal_exec", { exitCode: 1, signal: "SIGKILL" })).toBe("exit 1 · killed by SIGKILL");
    // A timed-out command also carries the signal the sandbox stopped it with; the timeout is the cue.
    expect(summarizeToolResult("terminal_exec", { exitCode: 143, timedOut: true, signal: "SIGTERM" })).toBe("exit 143 · timed out");
    expect(shellTerminationLabel({ timedOut: true, signal: "SIGKILL" })).toBe("timed out");
    expect(shellTerminationLabel({ cancelled: true, timedOut: true, signal: "SIGTERM" })).toBe("cancelled");
    expect(shellTerminationLabel({ signal: "SIGTERM" })).toBe("killed by SIGTERM");
    expect(summarizeToolResult("shell", { exitCode: 130, cancelled: true })).toBe("exit 130 · cancelled");
    expect(summarizeToolResult("terminal_exec", { exitCode: 0 }, false)).toBe("failed");
  });

  it("write → wrote <path>", () => {
    expect(summarizeToolResult("file_write", { path: "src/api.ts" })).toBe("wrote src/api.ts");
    expect(summarizeToolResult("write_file", { ok: true })).toBe("written");
  });

  it("a file tool that reports ok: false → never wrote, written or done", () => {
    expect(summarizeToolResult("file_write", { ok: false, path: "big.txt", error: "Not written: too short" })).toBe("refused, nothing written");
    for (const name of ["edit_file", "file_delete", "file_move"]) {
      expect(summarizeToolResult(name, { ok: false, path: "big.txt", error: "refused" }), name).toBe("failed");
    }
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
  it("a content {ok:false, error} result says it failed, never 'done' (the cause stands in the result)", () => {
    expect(summarizeToolResult("edit_file", { ok: false, path: "math.js", error: "edit 1: oldString not found" })).toBe("failed");
    expect(summarizeToolResult("web_fetch", { ok: false, error: "Refusing a non-public web destination" })).toBe("failed");
    expect(summarizeToolResult("mystery_tool", { ok: false })).toBe("failed");
  });

  it("an MCP content array summarizes as its first text line", () => {
    expect(summarizeToolResult("adder__add", { content: [{ type: "text", text: "SUM=42 (adder-mcp)\nmore" }] })).toBe("SUM=42 (adder-mcp)");
  });
});

describe("the card of the forget tool", () => {
  const text = "The user's boat is called Swift.";
  it.each([
    [{ ok: true, forgotten: 1, erased: [text], proof: [{ hash: "", verified: true }], note: "erased + verified absent" }, `erased for good: “${text}”`],
    [{ ok: false, forgotten: 0, proof: [], reason: "which_memory", closest: [{ id: "m1", text }], note: "NOTHING was erased" }, "nothing erased: it is not clear which memory is meant"],
    [{ ok: true, forgotten: 0, proof: [], note: "nothing matched" }, "nothing erased: no memory matches"],
    [{ ok: false, forgotten: 0, proof: [], note: "could not read memory; nothing was forgotten" }, "nothing erased: memory could not be read"],
    [{ ok: false, forgotten: 0, erased: [], proof: [], failed: [{ id: "m1", reason: "it is no longer stored" }], note: "" }, "not erased: it is no longer stored"],
    [{ ok: true, forgotten: 1, erased: [text], proof: [{ hash: "", verified: false }], note: "erased, NOT verified absent" }, `erased, not confirmed: “${text}”`],
    [{ ok: true, forgotten: 2, proof: [], note: "an answer of an older release" }, "erased for good: 2 memories"]
  ])("says in plain words what happened: %#", (content, line) => {
    expect(summarizeToolResult("forget", content)).toBe(line);
    expect(statusToolCardDetail("forget", content)).toBe(line);
  });

  it("says on the collapsed card how many were erased when others were not, also when the call counts as failed", () => {
    const partly = { ok: false, forgotten: 1, erased: [text], proof: [{ hash: "", verified: true }], failed: [{ id: "m3", reason: "its text has changed" }], note: "" };
    expect(summarizeToolResult("forget", partly, false)).toBe("1 erased for good, 1 not erased");
    expect(summarizeToolResult("forget", { error: "offline" }, false)).toBe("failed");
  });

  it("says what went with it: copies kept with messages, and earlier requests", () => {
    const lines = (more: object) => statusToolCardDetail("forget", { ok: true, forgotten: 1, erased: [text], proof: [], note: "", ...more });
    expect(lines({ copiesErased: 2, earlierRequestsKeptOut: 1 })).toBe([
      `erased for good: “${text}”`,
      "2 copies of it that memory had kept are gone, too; the chats keep what was written",
      "given to no chat from now on: 1 earlier request of yours with it"
    ].join("\n"));
    expect(lines({ copiesErased: 1 })).toContain("1 copy of it that memory had kept is gone, too");
    expect(lines({})).toBe(`erased for good: “${text}”`);
  });

  it("names every erased memory, every one that was not, and what is still stored", () => {
    expect(statusToolCardDetail("forget", {
      ok: false, forgotten: 2, erased: [text, "The boat trailer is in Kiel."], proof: [], failed: [{ id: "m3", reason: "its text has changed" }],
      stillStored: [{ id: "m4", text }], note: ""
    })).toBe([`erased for good: “${text}”`, "erased for good: “The boat trailer is in Kiel.”", "not erased: its text has changed", "still stored: 1 other memory says the same"].join("\n"));
  });
});
