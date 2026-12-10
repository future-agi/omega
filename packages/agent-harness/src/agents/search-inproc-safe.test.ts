import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, ToolExecutionContext } from "@omega/core";
import { workspaceSearchTool, type WorkspaceRetrievalOptions } from "./search.js";
import { createAgentWorkspace } from "./workspace.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(text?: string, options: WorkspaceRetrievalOptions = { enabled: true }) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-search-inproc-")));
  roots.push(root);
  if (text !== undefined) await writeFile(path.join(root, "a.txt"), text);
  const controller = new AbortController();
  const sandbox = createAgentWorkspace(root, controller.signal, [], options);
  const context = { sandbox, signal: controller.signal } as ToolExecutionContext;
  const tool = workspaceSearchTool(options);
  return { sandbox, controller, execute: async (input: JsonObject) => await tool.execute(input, context) as JsonObject };
}

const unsafePatterns = [
  "(a+)+$", "(a|a)*$", "(.*a){20}", "a*b*c*", "a*a*b", String.raw`\w*\w*x`,
  "(ab)+", "(?:ab)?", "(a){1}", "a{33}", "a{1,33}", "a{33,}",
  String.raw`(a)\1`, String.raw`(?<name>a)\k<name>`, "(?=a)a", "(?!b)a", "(?<=a)b", "(?<!a)b",
  "a*|b*", "a{0,}b+", String.raw`\141`, String.raw`\u{61}`
];

describe("in-process search safe-subset contract", () => {
  it.each(unsafePatterns)("refuses %s before listing or reading even an empty workspace", async (query) => {
    const session = await fixture();
    const list = vi.spyOn(session.sandbox, "listEntriesBounded");
    const read = vi.spyOn(session.sandbox, "readFileBytes");
    const started = performance.now();
    await expect(session.execute({ query, mode: "regex" })).rejects.toMatchObject({
      name: "UnsafeSearchRegexError", code: "UNSAFE_SEARCH_REGEX",
      message: "regex not in the safe subset; use literal or a simpler pattern"
    });
    expect(performance.now() - started).toBeLessThan(200);
    expect(list).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ["foo.*bar", "foo something bar"], [String.raw`\bname\b`, "a name here"],
    [String.raw`[A-Z]\w+`, "Name"], ["ab{1,32}c", "abbbc"],
    ["^a{2}b?$", "aab"], ["(foo|bar)baz", "barbaz"],
    [String.raw`\*\+\{2\}`, "*+{2}"], [String.raw`[+*?]+`, "+*?"],
    ["a{2,}b", "aaaab"]
  ])("keeps safe pattern %s matching", async (query, line) => {
    const session = await fixture(`no match\n${line}`);
    const result = await session.execute({ query, mode: "regex" });
    expect(result).toMatchObject({ status: "complete", truncated: false, results: [{ path: "a.txt", line: 2, text: line }] });
  });

  it("only regex skips lines longer than 4096 code units and retains partial across pages", async () => {
    const session = await fixture(`${"a".repeat(4097)}\n${"a".repeat(4096)}\na`);
    const first = await session.execute({ query: "a+", mode: "regex", maxResults: 1 });
    expect(first).toMatchObject({ status: "partial", truncated: true, results: [{ path: "a.txt", line: 2, text: "a".repeat(500) }] });
    expect(typeof first.nextCursor).toBe("string");
    const second = await session.execute({ query: "a+", mode: "regex", cursor: first.nextCursor! });
    expect(second).toMatchObject({ status: "partial", truncated: true, results: [{ path: "a.txt", line: 3, text: "a" }] });
    expect(second.nextCursor).toBeUndefined();
    const literal = await session.execute({ query: "a", mode: "literal" });
    expect(literal).toMatchObject({ status: "complete", truncated: false, skipped: 0 });
    expect((literal.results as Array<{ line: number }>).map((hit) => hit.line)).toEqual([1, 2, 3]);
  });

  it("does not report an all-skipped file as a complete no-match", async () => {
    const session = await fixture("a".repeat(4097));
    expect(await session.execute({ query: "a", mode: "regex" })).toMatchObject({ status: "partial", truncated: true, results: [] });
  });

  it("keeps literal results, case folding, context, and pagination unchanged", async () => {
    const session = await fixture("before\r\nNeedle .*\r\nneedle .*\r\nafter");
    const first = await session.execute({ query: "needle .*", caseSensitive: false, contextLines: 1, maxResults: 1 });
    expect(first.results).toEqual([{ path: "a.txt", line: 2, text: "Needle .*", context: ["before", "Needle .*", "needle .*"] }]);
    const rest = await session.execute({ query: "needle .*", caseSensitive: false, contextLines: 1, cursor: first.nextCursor! });
    expect(rest).toMatchObject({ status: "complete", results: [{ path: "a.txt", line: 3, text: "needle .*", context: ["Needle .*", "needle .*", "after"] }] });
  });

  it("checks the deadline between lines and resumes at the first unscanned line", async () => {
    const session = await fixture(Array.from({ length: 100 }, () => "hit").join("\n"), { enabled: true, caps: { deadlineMs: 10 } });
    const read = session.sandbox.readFileBytes!.bind(session.sandbox);
    let reading = false, now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => reading ? ++now : now);
    session.sandbox.readFileBytes = async (...args) => { const bytes = await read(...args); reading = true; return bytes; };
    const first = await session.execute({ query: "hit", mode: "regex", maxResults: 200 });
    expect(first).toMatchObject({ status: "partial", stopReason: "deadline", truncated: true });
    const hits = first.results as Array<{ line: number }>;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThan(100);
    reading = false;
    session.sandbox.readFileBytes = read;
    const rest = await session.execute({ query: "hit", mode: "regex", maxResults: 200, cursor: first.nextCursor! });
    expect(rest.status).toBe("complete");
    expect([...hits, ...(rest.results as Array<{ line: number }>)].map((hit) => hit.line)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  });

  it("yields between lines so an asynchronous abort can interrupt a large file", async () => {
    const session = await fixture("aaaa\n".repeat(100_000));
    const read = session.sandbox.readFileBytes!.bind(session.sandbox);
    session.sandbox.readFileBytes = async (...args) => {
      const bytes = await read(...args);
      setImmediate(() => session.controller.abort(new Error("cancel between lines")));
      return bytes;
    };
    await expect(session.execute({ query: "a*b", mode: "regex" })).rejects.toThrow("cancel between lines");
  });
});
