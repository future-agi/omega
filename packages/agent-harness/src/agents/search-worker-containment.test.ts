import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, ToolExecutionContext } from "@omega/core";
import { workspaceSearchTool, type WorkspaceRetrievalOptions } from "./search.js";
import { createAgentWorkspace } from "./workspace.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-search-containment-")));
  roots.push(root);
  await Promise.all(Object.entries(files).map(([file, text]) => writeFile(path.join(root, file), text)));
  return root;
}
function search(root: string, options: WorkspaceRetrievalOptions = { enabled: true }, controller = new AbortController()) {
  const sandbox = createAgentWorkspace(root, controller.signal, [], options);
  const context = { sandbox, signal: controller.signal } as ToolExecutionContext;
  const tool = workspaceSearchTool(options);
  return { sandbox, context, controller, execute: async (input: JsonObject) => await tool.execute(input, context) as JsonObject };
}

describe("search Worker containment and parity", () => {
  it("keeps legacy literal and v2 literal results, including pagination and context", async () => {
    const root = await fixture({ "a.txt": "before\r\nneedle one\r\nNeedle two\r\nafter\r\nneedle three" });
    const old = await search(root, {}).execute({ query: "needle" });
    expect(old.results).toEqual([
      { path: "a.txt", line: 2, text: "needle one" }, { path: "a.txt", line: 5, text: "needle three" }
    ]);
    const session = search(root);
    const first = await session.execute({ query: "needle", caseSensitive: false, contextLines: 1, maxResults: 1 });
    expect(first.results).toEqual([{ path: "a.txt", line: 2, text: "needle one", context: ["before", "needle one", "Needle two"] }]);
    expect(first).toMatchObject({ status: "partial", stopReason: "results", truncated: true });
    expect(typeof first.nextCursor).toBe("string");
    const rest = await session.execute({ query: "needle", caseSensitive: false, contextLines: 1, maxResults: 10, cursor: first.nextCursor! });
    expect(rest.results).toEqual([
      { path: "a.txt", line: 3, text: "Needle two", context: ["needle one", "Needle two", "after"] },
      { path: "a.txt", line: 5, text: "needle three", context: ["after", "needle three"] }
    ]);
    expect(rest).toMatchObject({ status: "complete", truncated: false });
  });

  it("refuses a catastrophic regex before reading the dangerous input", async () => {
    const root = await fixture({ "a.txt": "a".repeat(100_000) + "!" });
    const session = search(root, { enabled: true, caps: { deadlineMs: 800 } });
    let read = false;
    const readBytes = session.sandbox.readFileBytes!.bind(session.sandbox);
    session.sandbox.readFileBytes = async (...args) => { const bytes = await readBytes(...args); read = true; return bytes; };
    const started = performance.now();
    await expect(session.execute({ query: "(a+)+$", mode: "regex" })).rejects.toMatchObject({ name: "UnsafeSearchRegexError", code: "UNSAFE_SEARCH_REGEX" });
    expect(read).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  }, 6000);

  it("cancels active safe regex search, and still rejects invalid expressions", async () => {
    const root = await fixture({ "a.txt": "aaaa\n".repeat(100_000) });
    const session = search(root);
    const readBytes = session.sandbox.readFileBytes!.bind(session.sandbox);
    let timer: ReturnType<typeof setImmediate> | undefined;
    session.sandbox.readFileBytes = async (...args) => {
      const bytes = await readBytes(...args);
      timer = setImmediate(() => session.controller.abort(new Error("cancel active search")));
      return bytes;
    };
    try { await expect(session.execute({ query: "a*b", mode: "regex" })).rejects.toThrow("cancel active search"); }
    finally { clearImmediate(timer); }
    await expect(search(root).execute({ query: "[", mode: "regex" })).rejects.toThrow("Invalid regular expression");
  }, 6000);

  it("retains the character cap and measures a large literal fixture without claiming a speedup", async () => {
    const root = await fixture(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [
      `f${String(i).padStart(3, "0")}.txt`, `${"x".repeat(4096)}\nneedle ${i}`
    ])));
    const started = performance.now();
    const result = await search(root).execute({ query: "needle", maxResults: 200 });
    const elapsedMs = performance.now() - started;
    expect((result.results as unknown[]).length).toBe(200);
    expect(result.filesScanned).toBe(200);
    expect(result.skipped).toBe(0);
    expect(elapsedMs).toBeLessThan(10_000);
    console.info(JSON.stringify({ fixture: "search-large-literal-200x4KiB", files: 200, elapsedMs }));
    const cappedRoot = await fixture({ "a.txt": Array.from({ length: 100 }, () => `needle ${"x".repeat(500)}`).join("\n") });
    const capped = await search(cappedRoot).execute({ query: "needle", maxResults: 200 });
    expect(capped).toMatchObject({ status: "partial", stopReason: "results" });
    expect((capped.results as Array<{ text: string }>).reduce((sum, hit) => sum + hit.text.length, 0)).toBe(12_000);
  }, 15_000);
});
