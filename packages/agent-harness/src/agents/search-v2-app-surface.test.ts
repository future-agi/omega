import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type JsonObject, type ModelProvider, type ToolExecutionContext, type ToolResult } from "@omega/core";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { call, toolText } from "./phase3.fixture.js";
import { workspaceRetrievalCaps, workspaceSearchTool, type WorkspaceRetrievalOptions } from "./search.js";
import * as workspaceApi from "./workspace.js";
import type { OmegaAgentEvent } from "./types.js";

// The intersection keeps RED executable/type-correct before the host option exists.
type AppOptions = Parameters<typeof createOmegaAgent>[0] & { readonly workspaceRetrieval?: WorkspaceRetrievalOptions };
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(files: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-search-app-")));
  roots.push(root);
  await Promise.all(Object.entries(files).map(([file, text]) => writeFile(path.join(root, file), text)));
  return root;
}
async function runApp(root: string, provider: ModelProvider, overrides: Partial<AppOptions> = {}, signal?: AbortSignal) {
  const options: AppOptions = { provider, workspaceRoot: root, persistence: "ephemeral",
    workspaceRetrieval: { enabled: true }, ...overrides };
  const handle = await createOmegaAgent(options), events: OmegaAgentEvent[] = [];
  try {
    for await (const event of handle.stream({ task: "Inspect the synthetic workspace fixture", ...(signal ? { signal } : {}) })) events.push(event);
  } finally { await handle.close(); }
  const finish = events.findLast((event) => event.type === "finish");
  expect(finish?.type).toBe("finish");
  if (finish?.type !== "finish") throw new Error("missing finish");
  const results = events.flatMap((event) => event.type === "tool-result" ? [event.result as ToolResult] : []);
  return { events, results, result: finish.result };
}
function content(result: ToolResult | undefined): JsonObject {
  expect(result, "the application emitted a tool result").toBeDefined();
  expect(result!.ok, result!.error).toBe(true);
  return result!.content as JsonObject;
}
function pageProvider(name: string, input: JsonObject) {
  let sent = 0;
  return functionModel({ respond(request) {
    let cursor: string | undefined;
    if (sent) {
      // A refusal on BASE must become an assertion below, not a JSON parse failure.
      let previous: JsonObject;
      try { previous = JSON.parse(toolText(request, `page-${sent - 1}`)) as JsonObject; }
      catch { return "Stopped after the reported refusal"; }
      if (typeof previous.nextCursor !== "string" || sent >= 16) return "Finished fixture pages";
      cursor = previous.nextCursor;
    }
    return { toolCalls: [call(`page-${sent++}`, name, { ...input, ...(cursor ? { cursor } : {}) })] };
  } });
}
const candidateNames = Array.from({ length: 137 }, (_, n) => `file-${String(n).padStart(3, "0")}.txt`);

describe("retrieval v2 standard application surface", () => {
  it("R18-01 offers v2 search and glob schemas only after host opt-in", async () => {
    const root = await fixture(), provider = scriptedModel({ turns: ["Inspect schemas"] });
    expect((await runApp(root, provider)).result.status).toBe("completed");
    const tools = provider.requests[0]!.tools;
    expect(tools.find((tool) => tool.name === "workspace_search")?.inputSchema).toMatchObject({
      required: ["query"], additionalProperties: false, properties: {
        mode: { enum: ["literal", "regex"] }, glob: { type: "string" }, caseSensitive: { type: "boolean" },
        contextLines: { minimum: 0, maximum: 3 }, cursor: { type: "string" }, maxResults: { maximum: 200 }
      }
    });
    expect(tools.find((tool) => tool.name === "workspace_glob")?.inputSchema).toMatchObject({
      required: ["pattern"], additionalProperties: false, properties: {
        pattern: { type: "string" }, path: { type: "string" }, cursor: { type: "string" }, maxResults: { maximum: 1000 }
      }
    });
    expect(tools.some((tool) => /shell|terminal/.test(tool.name))).toBe(false);
    for (const workspaceRetrieval of [undefined, { enabled: false }]) {
      const disabled = scriptedModel({ turns: ["No model or environment opt-in"] });
      await runApp(root, disabled, { workspaceRetrieval, env: { OMEGA_WORKSPACE_RETRIEVAL_V2: "true" } });
      const offered = disabled.requests[0]!.tools;
      expect(offered.some((tool) => tool.name === "workspace_glob")).toBe(false);
      expect(offered.find((tool) => tool.name === "workspace_search")?.inputSchema).toEqual(workspaceSearchTool().inputSchema);
    }
  });

  it("R18-02 finds target content in a 30 KB file with matching default workspace bounds", async () => {
    const tail = "\nR18-TARGET\n", text = "x".repeat(30_000 - tail.length) + tail;
    expect(Buffer.byteLength(text)).toBe(30_000);
    const root = await fixture({ "target.txt": text });
    const provider = scriptedModel({ turns: [{ toolCalls: [call("search", "workspace_search", { query: "R18-TARGET" })] }, "Found fixture"] });
    const run = await runApp(root, provider);
    expect(run.result.status).toBe("completed");
    expect(content(run.results[0])).toMatchObject({ protocol: "omega-workspace-retrieval/v2", status: "complete",
      truncated: false, skipped: 0, filesScanned: 1, bytesRead: 30_000,
      results: [{ path: "target.txt", line: 2, text: "R18-TARGET" }] });
  });

  it("R18-03 discovers glob paths beyond the first 100 candidates without approval", async () => {
    const root = await fixture(Object.fromEntries(candidateNames.map((name) => [name, "fixture"])));
    const provider = scriptedModel({ turns: [{ toolCalls: [call("glob", "workspace_glob", { pattern: "file-*.txt" })] }, "Discovered fixture"] });
    const approval = vi.fn(() => false), run = await runApp(root, provider, { approval });
    expect(run.result.status).toBe("completed");
    const page = content(run.results[0]);
    expect(page).toMatchObject({ status: "complete", truncated: false, filesScanned: 137 });
    expect(page.results).toEqual(candidateNames);
    expect((page.results as string[]).indexOf("file-136.txt")).toBeGreaterThan(100);
    expect(approval).not.toHaveBeenCalled();
  }, 20_000);

  it("R18-04 continues search and glob pages with every hit exactly once", async () => {
    const root = await fixture(Object.fromEntries(candidateNames.map((name) => [name, "needle first\nneedle second"])));
    const workspaceRetrieval = { enabled: true, caps: { files: 31, entries: 2000, perFileBytes: 40_000, totalBytes: 150_000 } };
    for (const name of ["workspace_search", "workspace_glob"]) {
      const input: JsonObject = name === "workspace_search" ? { query: "needle", maxResults: 47 } : { pattern: "file-*.txt", maxResults: 47 };
      const run = await runApp(root, pageProvider(name, input), { workspaceRetrieval, maxTurns: 20, maxModelCalls: 22 });
      expect(run.result.status).toBe("completed");
      const pages = run.results.map(content);
      // BASE search has hits, but no continuation. This is the intended RED assertion.
      expect(pages[0]?.nextCursor, "a bounded first page must be continuable").toBeTypeOf("string");
      expect(pages.length).toBeGreaterThan(1);
      for (const page of pages.slice(0, -1)) expect(page).toMatchObject({ status: "partial", truncated: true, nextCursor: expect.any(String) });
      for (const page of pages) {
        expect(page.filesScanned).toBeLessThanOrEqual(31);
        expect(page.entriesVisited).toBeLessThanOrEqual(2000);
        expect(page.bytesRead).toBeLessThanOrEqual(150_000);
      }
      expect(pages.at(-1)).toMatchObject({ status: "complete", truncated: false, cumulativeSkipped: 0 });
      expect(pages.at(-1)?.nextCursor).toBeUndefined();
      const all = pages.flatMap((page) => page.results as unknown[]);
      const ids = name === "workspace_glob" ? all : all.map((hit) => {
        const found = hit as { path: string; line: number };
        return `${found.path}:${found.line}`;
      });
      const expected = name === "workspace_glob" ? candidateNames : candidateNames.flatMap((file) => [`${file}:1`, `${file}:2`]);
      expect(ids).toEqual(expected);
      expect(new Set(ids).size).toBe(expected.length);
    }
  }, 30_000);

  it("R18-05 preserves host caps and truthful skipped coverage through continuation", async () => {
    const root = await fixture({ "a.txt": "x".repeat(30_000), "b.txt": "needle\nneedle\nneedle" });
    const workspaceRetrieval = { enabled: true, caps: { perFileBytes: 128, totalBytes: 1024, files: 1, entries: 64 } };
    const run = await runApp(root, pageProvider("workspace_search", { query: "needle", maxResults: 1 }), { workspaceRetrieval });
    expect(run.result.status).toBe("completed");
    const pages = run.results.map(content);
    expect(pages[0]).toMatchObject({ status: "partial", skippedReasons: { tooLarge: 1 }, nextCursor: expect.any(String) });
    expect(pages.at(-1)).toMatchObject({ status: "partial", truncated: false, cumulativeSkipped: 1, cumulativeSkippedReasons: { tooLarge: 1 } });
    expect(pages.at(-1)?.nextCursor).toBeUndefined();
    expect(pages.flatMap((page) => page.results as unknown[])).toEqual([1, 2, 3].map((line) => ({ path: "b.txt", line, text: "needle" })));
    for (const page of pages) {
      expect(page.filesScanned).toBeLessThanOrEqual(1);
      expect(page.bytesRead).toBeLessThanOrEqual(129);
    }
  });

  it("R18-06 retains v2 when named sessions rebuild the tool bundle", async () => {
    const root = await fixture({ "visible.txt": "fixture" });
    const provider = scriptedModel({ turns: [{ toolCalls: [call("glob", "workspace_glob", { pattern: "*.txt" })] }, "Named fixture"] });
    const run = await runApp(root, provider, { persistence: "local", memory: false });
    expect(run.result.status).toBe("completed");
    expect(content(run.results[0])).toMatchObject({ protocol: "omega-workspace-retrieval/v2", results: ["visible.txt"] });
    expect(run.result.session?.durable).toBe(true);
  });

  it("R18-C1 control refuses protected paths and host-protected ordinary files", async () => {
    const marker = "synthetic protected fixture", root = await fixture({ "ordinary.txt": marker });
    const provider = scriptedModel({ turns: [{ toolCalls: [
      call("protected", "workspace_search", { query: "fixture", path: ".private" }),
      call("configured", "workspace_search", { query: "fixture" })
    ] }, "Refused fixture"] });
    const run = await runApp(root, provider, { env: { GOOGLE_APPLICATION_CREDENTIALS: path.join(root, "ordinary.txt") } });
    expect(run.result.status).toBe("completed");
    expect(run.results).toHaveLength(2);
    for (const result of run.results) {
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/Protected workspace path refused/);
    }
    expect(JSON.stringify(provider.requests)).not.toContain(marker);
  });

  it("R18-C2 control rejects unsafe regex before workspace I/O", async () => {
    const root = await fixture(), controller = new AbortController(), options = { enabled: true };
    // Existing v2 is available directly on BASE; prove the exact safety refusal, not a schema error.
    const sandbox = workspaceApi.createAgentWorkspace(root, controller.signal, [], options);
    const list = vi.spyOn(sandbox, "listEntriesBounded"), read = vi.spyOn(sandbox, "readFileBytes");
    await expect(workspaceSearchTool(options).execute({ query: "(a+)+$", mode: "regex" },
      { sandbox, signal: controller.signal } as ToolExecutionContext)).rejects.toMatchObject({
      name: "UnsafeSearchRegexError", code: "UNSAFE_SEARCH_REGEX"
    });
    expect(list).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
    const provider = scriptedModel({ turns: [{ toolCalls: [call("unsafe", "workspace_search", { query: "(a+)+$", mode: "regex" })] }, "Refused regex"] });
    const run = await runApp(root, provider);
    expect(run.result.status).toBe("completed");
    expect(run.results).toHaveLength(1);
    expect(run.results[0]?.ok).toBe(false);
    // BASE rejects the unavailable mode at validation; FIX must reach the same safe-subset guard.
    const schema = provider.requests[0]!.tools.find((tool) => tool.name === "workspace_search")!.inputSchema;
    if ((schema.properties as Record<string, unknown>).mode) {
      expect(run.results[0]?.error).toMatch(/regex not in the safe subset/);
    }
  });

  it("R18-C3 control honors cancellation during an application search read", async () => {
    const root = await fixture({ "a.txt": "needle\n".repeat(100) }), controller = new AbortController();
    const original = LocalSandbox.prototype.readFileBytes;
    const read = vi.spyOn(LocalSandbox.prototype, "readFileBytes").mockImplementation(async function (this: LocalSandbox, ...args) {
      const bytes = await original.apply(this, args);
      controller.abort(new Error("cancel application search read"));
      return bytes;
    });
    const provider = scriptedModel({ turns: [{ toolCalls: [call("cancel", "workspace_search", { query: "needle" })] }, "Must not complete"] });
    const run = await runApp(root, provider, {}, controller.signal);
    expect(read).toHaveBeenCalled();
    expect(run.events.some((event) => event.type === "tool-start" && event.tool === "workspace_search")).toBe(true);
    expect(run.result.status).toBe("canceled");
    expect(run.results.some((result) => result.ok)).toBe(false);
    expect(provider.calls).toBe(1);
  });

  it("R18-07 keeps file_list defaults when retrieval entries are capped at 64", async () => {
    const root = await fixture(Object.fromEntries(candidateNames.slice(0, 70).map((name) => [name, "fixture"])));
    const provider = scriptedModel({ turns: [{ toolCalls: [call("list", "file_list", {})] }, "Listed fixture"] });
    const run = await runApp(root, provider, { workspaceRetrieval: { enabled: true, caps: { entries: 64 } } });
    expect(run.result.status).toBe("completed");
    expect(run.results).toHaveLength(1);
    expect(JSON.stringify(content(run.results[0]))).toContain("file-069.txt");
    // BASE already lists successfully, but does not expose the opted-in retrieval surface.
    expect(provider.requests[0]!.tools.some((tool) => tool.name === "workspace_glob")).toBe(true);
  });

  it("R18-08 prevents workspace I/O after a retrieval tool timeout", async () => {
    const root = await fixture({ "visible.txt": "needle" });
    let release!: () => void, settled!: () => void, entered = false;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const finished = new Promise<void>((resolve) => { settled = resolve; });
    const makeWorkspace = workspaceApi.createAgentWorkspace;
    const nativeList = vi.spyOn(LocalSandbox.prototype, "listEntriesBounded");
    const nativeRead = vi.spyOn(LocalSandbox.prototype, "readFileBytes");
    vi.spyOn(workspaceApi, "createAgentWorkspace").mockImplementation((...args) => {
      const sandbox = makeWorkspace(...args), list = sandbox.listEntriesBounded!.bind(sandbox);
      // Hold at the real guarded workspace boundary, then release only after Core reports timeout.
      // No fake signal/timer: the original guard and native I/O implementation run unchanged.
      sandbox.listEntriesBounded = async (...listArgs) => {
        entered = true; await held;
        try { return await list(...listArgs); } finally { settled(); }
      };
      return sandbox;
    });
    let calls = 0;
    const provider = functionModel({ respond: async () => {
      if (++calls === 1) return { toolCalls: [call("timeout", "workspace_search", { query: "needle" })] };
      // Keep the run alive until the timed-out body settles; run-finalization abort must not mask the bug.
      await finished;
      return "Recovered after the tool timeout";
    } });
    const options: AppOptions = { provider, workspaceRoot: root, persistence: "ephemeral",
      workspaceRetrieval: { enabled: true }, toolTimeoutMs: 100 };
    const handle = await createOmegaAgent(options), events: OmegaAgentEvent[] = [];
    try {
      for await (const event of handle.stream("Search the fixture")) {
        events.push(event);
        if (event.type === "tool-result") {
          expect(entered).toBe(true);
          expect(event.result).toMatchObject({ ok: false, metadata: { timedOut: true } });
          expect(nativeList).not.toHaveBeenCalled();
          release();
        }
      }
      await finished;
      expect(events.filter((event) => event.type === "tool-result")).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: "finish", result: { status: "completed" } });
      expect(provider.calls).toBe(2);
      expect(nativeList).not.toHaveBeenCalled();
      expect(nativeRead).not.toHaveBeenCalled();
    } finally { release(); await handle.close(); }
  });

  it("R18-09 refuses suspended-session resume with different normalized retrieval caps", async () => {
    const root = await fixture(), workspaceRetrieval = { enabled: true, caps: { entries: 64 } };
    const options: AppOptions = { workspaceRoot: root, persistence: "local", memory: false,
      durableApprovals: true, workspaceRetrieval,
      provider: scriptedModel({ turns: [{ toolCalls: [call("write", "file_write", { path: "approved.txt", content: "approved fixture" })] }] }) };
    const first = await createOmegaAgent(options);
    const suspended = await first.run({ task: "Write the fixture", sessionId: "r18-policy" }).finally(() => first.close());
    expect(suspended.status).toBe("suspended");
    const resume = { sessionId: "r18-policy", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } };
    const changedProvider = scriptedModel({ turns: ["Must not run"] });
    const changed = await createOmegaAgent({ ...options, provider: changedProvider,
      workspaceRetrieval: { enabled: true, caps: { entries: 65 } } } as AppOptions);
    try {
      await expect(changed.run(resume)).rejects.toMatchObject({ code: "mismatch" });
      expect(changedProvider.calls).toBe(0);
      await expect(readFile(path.join(root, "approved.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await changed.close(); }
    // Explicit defaults and omitted defaults have the same normalized identity; the refusal consumed nothing.
    const same = await createOmegaAgent({ ...options, provider: scriptedModel({ turns: ["Approved fixture"] }),
      workspaceRetrieval: { enabled: true, caps: workspaceRetrievalCaps(workspaceRetrieval) } } as AppOptions);
    try {
      expect((await same.run(resume)).status).toBe("completed");
      expect(await readFile(path.join(root, "approved.txt"), "utf8")).toBe("approved fixture");
    } finally { await same.close(); }
  });
  it("R18-10 resumes a suspended retrieval-enabled persisted session with identical caps", async () => {
    const root = await fixture(), workspaceRetrieval = { enabled: true, caps: { entries: 64 } };
    const options: AppOptions = { workspaceRoot: root, persistence: "local", memory: false,
      durableApprovals: true, workspaceRetrieval,
      provider: scriptedModel({ turns: [{ toolCalls: [call("write", "file_write", { path: "resumed.txt", content: "resumed fixture" })] }] }) };
    const first = await createOmegaAgent(options);
    const suspended = await first.run({ task: "Write the fixture", sessionId: "r18-resume" }).finally(() => first.close());
    expect(suspended.status).toBe("suspended");
    const again = await createOmegaAgent({ ...options, provider: scriptedModel({ turns: ["Resumed fixture"] }) });
    try {
      const resumed = await again.run({ sessionId: "r18-resume", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } });
      expect(resumed.status).toBe("completed");
      expect(await readFile(path.join(root, "resumed.txt"), "utf8")).toBe("resumed fixture");
    } finally { await again.close(); }
  });
});
