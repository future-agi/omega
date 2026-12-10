import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile, readFile, mkdir, symlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineTool, LocalSandbox, type JsonObject, type ToolDefinition, type ToolExecutionContext } from "@omega/core";
import * as searchModule from "./search.js";
import { createAgentWorkspace } from "./workspace.js";
import { createOmegaAgentTools, WORKSPACE_READ_TOOLS, WORKSPACE_WRITE_TOOLS } from "./tools.js";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { applicationApprovals } from "./approvals.js";
import { agentId, toolText } from "./phase3.fixture.js";
import type { OmegaPreActionAuthorizationInput, ToolApprovalRequest } from "@omega/core";

const dirs: string[] = [];
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-tools-matrix-")));
  dirs.push(root); return root;
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const enabled = { enabled: true };
// Reflect keeps the RED tests executable against the old, zero-argument factory.
const search = (options: object = enabled): ToolDefinition => Reflect.apply(searchModule.workspaceSearchTool, undefined, [options]);
const glob = (options: object = enabled): ToolDefinition => {
  const factory = Reflect.get(searchModule, "workspaceGlobTool");
  expect(factory, "workspaceGlobTool exists").toBeTypeOf("function");
  return Reflect.apply(factory, undefined, [options]) as ToolDefinition;
};
function workspace(root: string, options: object = enabled, protectedFiles: readonly string[] = []) {
  const signal = new AbortController().signal;
  const sandbox = Reflect.apply(createAgentWorkspace, undefined, [root, signal, protectedFiles, options]) as ReturnType<typeof createAgentWorkspace>;
  return { sandbox, signal } as ToolExecutionContext;
}
const execute = async (tool: ToolDefinition, input: JsonObject, context: ToolExecutionContext) => await tool.execute(input, context) as JsonObject;

describe("AG-056 retrieval v2 (host opt-in)", () => {
  it("keeps the v1 schema and tools when disabled", () => {
    expect(search({}).inputSchema).toEqual(searchModule.workspaceSearchTool().inputSchema);
    const tools = createOmegaAgentTools({ maxTodoItems: 8, onTodo() {} }).tools;
    expect(tools.some((tool) => tool.name === "workspace_glob")).toBe(false);
    expect(() => glob({ enabled: false })).toThrow(/disabled/);
  });

  it("finds a late needle in 300 files including a 60KB file", async () => {
    const root = await fixture();
    await Promise.all(Array.from({ length: 300 }, (_, n) => writeFile(path.join(root, `file-${String(n).padStart(3, "0")}.txt`),
      n === 299 ? `${("x".repeat(40) + "\n").repeat(1499)}NEEDLE\n` : "not a match\n")));
    const result = await execute(search(), { query: "NEEDLE" }, workspace(root));
    expect(result).toMatchObject({ protocol: "omega-workspace-retrieval/v2", status: "complete", truncated: false,
      results: [{ path: "file-299.txt", line: 1500, text: "NEEDLE" }], filesScanned: 300 });
  }, 20_000);

  it("matches root and nested markdown, never protected names", async () => {
    const root = await fixture(); await mkdir(path.join(root, "docs"));
    for (const file of ["README.md", "docs/guide.md", "plain.txt", ".hidden.md", "secret.md"]) await writeFile(path.join(root, file), "fixture");
    const result = await execute(glob(), { pattern: "**/*.md" }, workspace(root));
    expect(result.results).toEqual(["README.md", "docs/guide.md"]);
    for (const input of ["../outside", ".hidden", "/tmp", "credentials"]) {
      await expect(execute(glob(), { pattern: "**", path: input }, workspace(root))).rejects.toThrow();
    }
  });

  it.each(["glob", "search"] as const)("%s normalizes equivalent directory roots before filtering", async (kind) => {
    const root = await fixture(); await mkdir(path.join(root, "docs"));
    await writeFile(path.join(root, "docs", "guide.md"), "NEEDLE");
    const tool = kind === "glob" ? glob() : search(), ctx = workspace(root);
    const input: JsonObject = kind === "glob" ? { pattern: "*.md" } : { query: "NEEDLE", glob: "*.md" };
    const expected = kind === "glob" ? ["docs/guide.md"] : [{ path: "docs/guide.md", line: 1, text: "NEEDLE" }];
    for (const directory of ["docs", "docs/", "docs//", "./docs/."]) {
      expect(await execute(tool, { ...input, path: directory }, ctx)).toMatchObject({ status: "complete", results: expected });
    }
    for (const directory of ["/", "../docs", "docs/../docs", "docs/\\\\", "docs/secret/.."])
      await expect(execute(tool, { ...input, path: directory }, ctx)).rejects.toThrow();
  });

  it.each(["glob", "search"] as const)("%s respects the cumulative entry cap and resumes a deferred directory", async (kind) => {
    const root = await fixture(); await mkdir(path.join(root, "a")); await mkdir(path.join(root, "b"));
    for (const n of [1, 2, 3]) await writeFile(path.join(root, "a", `${n}.txt`), "needle");
    const options = { enabled: true, caps: { entries: 4 } };
    const tool = kind === "glob" ? glob(options) : search(options), ctx = workspace(root, options);
    const input: JsonObject = kind === "glob" ? { pattern: "**/*" } : { query: "needle" };
    let result = await execute(tool, input, ctx);
    const all: unknown[] = [];
    for (let page = 0; page < 8; page++) {
      expect(result.entriesVisited).toBeLessThanOrEqual(4);
      all.push(...result.results as unknown[]);
      if (!result.nextCursor) break;
      result = await execute(tool, { ...input, cursor: result.nextCursor }, ctx);
    }
    expect(result).toMatchObject({ status: "complete", truncated: false });
    expect(result.nextCursor).toBeUndefined();
    expect(kind === "glob" ? all : all.map((hit) => (hit as { path: string }).path)).toEqual(["a/1.txt", "a/2.txt", "a/3.txt"]);
  });

  it.each(["binary", "nonUtf8", "tooLarge", "protected"] as const)("carries %s exclusions to the terminal continuation page", async (reason) => {
    const root = await fixture();
    const excluded = reason === "protected" ? ".hidden" : "a.txt";
    const content = reason === "binary" ? Buffer.from([0]) : reason === "nonUtf8" ? Buffer.from([255]) : "x".repeat(101);
    await writeFile(path.join(root, excluded), content); await writeFile(path.join(root, "b.txt"), "needle\nneedle");
    const options = { enabled: true, caps: { perFileBytes: 100 } }, tool = search(options), ctx = workspace(root, options);
    const first = await execute(tool, { query: "needle", maxResults: 1 }, ctx);
    expect(first).toMatchObject({ status: "partial", skippedReasons: { [reason]: 1 }, results: [{ line: 1 }] });
    expect(first.nextCursor).toBeTypeOf("string");
    const last = await execute(tool, { query: "needle", maxResults: 1, cursor: first.nextCursor! }, ctx);
    expect(last).toMatchObject({ status: "partial", skipped: 0, cumulativeSkipped: 1,
      cumulativeSkippedReasons: { [reason]: 1 }, results: [{ line: 2 }] });
    expect(last.nextCursor).toBeUndefined();
  });

  it("refuses credential identity and link aliases in glob, before disclosure", async () => {
    const root = await fixture(); const file = path.join(root, "ordinary.md"); await writeFile(file, "synthetic fixture");
    await expect(execute(glob(), { pattern: "**/*.md" }, workspace(root, enabled, [file]))).rejects.toThrow(/Protected/);
    await symlink("ordinary.md", path.join(root, "alias.md"));
    await link(file, path.join(root, "hard.md"));
    await expect(execute(glob(), { pattern: "**/*.md" }, workspace(root))).rejects.toThrow(/link traversal/);
  });

  it("has exact typed skip reasons and context with case-insensitive literals", async () => {
    const root = await fixture(); await writeFile(path.join(root, "a.txt"), "before\nNeedle\nafter");
    await writeFile(path.join(root, "b.txt"), Buffer.from([0, 1]));
    await writeFile(path.join(root, "c.txt"), Buffer.from([255]));
    await writeFile(path.join(root, "d.txt"), "x".repeat(101));
    const result = await execute(search({ enabled: true, caps: { perFileBytes: 100 } }),
      { query: "needle", caseSensitive: false, contextLines: 1 }, workspace(root));
    expect(result).toMatchObject({ status: "partial", skipped: 3, skippedReasons: { binary: 1, nonUtf8: 1, tooLarge: 1, protected: 0 },
      results: [{ path: "a.txt", line: 2, text: "Needle", context: ["before", "Needle", "after"] }] });
  });

  it("returns opaque, single-use continuation without dropping lines or changing queries", async () => {
    const root = await fixture(); await writeFile(path.join(root, "a.txt"), "needle\nneedle\nneedle");
    const tool = search(), ctx = workspace(root);
    const first = await execute(tool, { query: "needle", maxResults: 1 }, ctx);
    expect(first).toMatchObject({ truncated: true, results: [{ line: 1 }] }); expect(first.nextCursor).toBeTypeOf("string");
    await expect(execute(tool, { query: "different", maxResults: 1, cursor: first.nextCursor! }, ctx)).rejects.toThrow(/cursor/i);
    const second = await execute(tool, { query: "needle", maxResults: 1, cursor: first.nextCursor! }, ctx);
    expect(second.results).toMatchObject([{ line: 2 }]);
    await expect(execute(tool, { query: "needle", maxResults: 1, cursor: first.nextCursor! }, ctx)).rejects.toThrow(/cursor/i);
    await expect(execute(tool, { query: "needle", cursor: "forged" }, ctx)).rejects.toThrow(/cursor/i);
  });

  it("refuses a catastrophic regex before evaluating it and never hangs", async () => {
    const root = await fixture(); await writeFile(path.join(root, "line.txt"), `${"a".repeat(100_000)}!`);
    const started = Date.now();
    await expect(execute(search({ enabled: true, caps: { deadlineMs: 150 } }), { query: "(a+)+$", mode: "regex" }, workspace(root))).rejects.toMatchObject({ code: "UNSAFE_SEARCH_REGEX", message: expect.stringMatching(/simpler pattern/) });
    expect(Date.now() - started).toBeLessThan(3000);
    // Control: a safe pattern on the same line is not refused; the over-long line is skipped by the line cap and reported partial.
    const safe = await execute(search({ enabled: true, caps: { deadlineMs: 150 } }), { query: "a!", mode: "regex" }, workspace(root));
    expect(safe).toMatchObject({ protocol: "omega-workspace-retrieval/v2", status: "partial", truncated: true });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("returns bounded regex hits and rejects invalid pattern/options", async () => {
    const root = await fixture(); await writeFile(path.join(root, "a.txt"), "first\nNEEDLE42\nlast");
    expect(await execute(search(), { query: "needle[0-9]+", mode: "regex", caseSensitive: false }, workspace(root)))
      .toMatchObject({ results: [{ line: 2, text: "NEEDLE42" }] });
    const invalidInputs: JsonObject[] = [{ query: "[", mode: "regex" }, { query: "x", maxResults: 201 }, { query: "x", contextLines: 4 }, { query: "x", mode: "shell" }];
    for (const input of invalidInputs) {
      await expect(execute(search(), input, workspace(root))).rejects.toThrow();
    }
  });

  it("rejects missing glob patterns and cap combinations that cannot make progress", async () => {
    const root = await fixture(); await writeFile(path.join(root, "a.txt"), "fixture");
    await expect(execute(glob(), {}, workspace(root))).rejects.toThrow(/pattern/i);
    expect(() => search({ enabled: true, caps: { perFileBytes: 100, totalBytes: 100 } })).toThrow(/totalBytes/);
  });

  it("does not swallow policy failures or cancellation as successful empty results", async () => {
    const root = await fixture(); await writeFile(path.join(root, "normal.txt"), "needle");
    await expect(execute(search(), { query: "needle" }, workspace(root, enabled, [path.join(root, "normal.txt")]))).rejects.toThrow(/Protected/);
    const ctx = workspace(root), controller = new AbortController(); controller.abort(new Error("fixture cancellation"));
    await expect(execute(search(), { query: "needle", mode: "regex" }, { ...ctx, signal: controller.signal })).rejects.toThrow(/cancellation/);
  });
});

// Regression locks, not RED tests: they pass at their parent. They pin what the model is shown by file_list today
// (names and kinds only) and the refusal of a listing window above 1000 entries, so that a later change which lets
// core's metadata request through (or clamps instead of refusing) fails here and has to be an explicit decision.
describe("AG-056 file_list default listing metadata and window pin", () => {
  const fileList = (): ToolDefinition => {
    const tool = createOmegaAgentTools({ maxTodoItems: 8, onTodo() {} }).tools.find((candidate) => candidate.name === "file_list");
    expect(tool, "file_list is registered").toBeDefined();
    return tool as ToolDefinition;
  };
  async function populated() {
    const root = await fixture(); await mkdir(path.join(root, "docs"));
    await writeFile(path.join(root, "a.txt"), "x"); await writeFile(path.join(root, "b.md"), "xx");
    await writeFile(path.join(root, "docs", "c.txt"), "xxx");
    return root;
  }
  const names = [{ name: "a.txt", kind: "file" }, { name: "b.md", kind: "file" }, { name: "docs", kind: "directory" }];
  const metadataKeys = /"(?:size|modifiedAt)"/;

  it.each(["default", "enabled"] as const)("file_list returns names and kinds only with retrieval %s", async (mode) => {
    const root = await populated(), options = mode === "enabled" ? enabled : {};
    const listed = await execute(fileList(), { path: "." }, workspace(root, options));
    expect(listed.entries).toEqual(["a.txt", "b.md", "docs"]);
    expect(listed.details).toEqual(names);
    expect(JSON.stringify(listed)).not.toMatch(metadataKeys);
    const nested = await execute(fileList(), { path: "docs" }, workspace(root, options));
    expect(nested.details).toEqual([{ name: "c.txt", kind: "file" }]);
    expect(JSON.stringify(nested)).not.toMatch(metadataKeys);
  });

  it("the workspace sandbox drops a caller's metadata request at every listing entry point", async () => {
    const root = await populated(), { sandbox } = workspace(root, {});
    // Core's file_list asks for metadata on every regular file; the workspace must still answer with none.
    const bounded = await sandbox.listEntriesBounded!(".", { maxEntries: 10, maxFileMetadataEntries: 10 });
    expect(bounded.entries).toEqual(names);
    expect(JSON.stringify(bounded)).not.toMatch(metadataKeys);
    const plain = await sandbox.listEntries!(".");
    expect(plain).toEqual(names);
    expect(JSON.stringify(plain)).not.toMatch(metadataKeys);
    expect(await sandbox.listFiles(".")).toEqual(["a.txt", "b.md", "docs"]);
  });

  it("control: the same directory listed without the workspace override carries size and modifiedAt", async () => {
    const root = await populated();
    const local = new LocalSandbox({ mode: "local", root, inheritEnv: false, env: {}, secretEnv: [], commandDenylist: ["*"],
      antiLeak: { forbiddenPaths: [".omega", ".git"] } });
    const listing = await local.listEntriesBounded(".", { maxEntries: 10, maxFileMetadataEntries: 10 });
    expect(listing.entries.find((entry) => entry.name === "b.md")).toMatchObject({ kind: "file", size: 2, modifiedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    expect(JSON.stringify(listing)).toMatch(metadataKeys);
  });

  it("refuses a listing window above 1000 entries instead of clamping it", async () => {
    const root = await populated(), { sandbox } = workspace(root, {});
    for (const maxEntries of [0, 1001, 2000]) {
      await expect(sandbox.listEntriesBounded!(".", { maxEntries }), `maxEntries ${maxEntries}`)
        .rejects.toThrow(/Workspace listing requires maxEntries in 1\.\.1000; list a narrower directory/);
    }
    await expect(sandbox.listEntriesBounded!(".", { maxEntries: 1000 })).resolves.toMatchObject({ complete: true, truncated: false, totalEntries: 3 });
  });
});

describe("AG-060 enforcement matrix v1", () => {
  it("labels authority and unresolved dispatch coverage without claiming a complete matrix", async () => {
    const modulePath = "./controls.js";
    const { ENFORCEMENT_CONTROLS_V1 } = await import(modulePath);
    expect(ENFORCEMENT_CONTROLS_V1.protocol).toBe("omega-enforcement-controls/v1");
    expect(ENFORCEMENT_CONTROLS_V1.complete).toBe(false);
    for (const control of ENFORCEMENT_CONTROLS_V1.controls) {
      expect(["deterministic", "probabilistic", "advisory"]).toContain(control.kind);
      if (control.kind !== "deterministic") expect(control.grantsAuthority).toBe(false);
    }
    for (const id of ["model-registry", "nested-composite", "mcp-tool", "sandbox-shell", "delegation-child", "handoff-target", "durable-resume", "discovery", "code-bridge", "scratch-tools", "history-search", "skill", "browser-run", "completion-checks", "venue-approval-policy"]) {
      expect(ENFORCEMENT_CONTROLS_V1.paths.some((row: { id: string }) => row.id === id)).toBe(true);
    }
    expect(ENFORCEMENT_CONTROLS_V1.paths.filter((row: { state: string }) => row.state === "deferred").length).toBeGreaterThan(0);
  });

  it.each(["model-registry", "delegation-child", "handoff-target"] as const)("%s denies writes before a real effect and returns denial to the model", async (route) => {
    const root = await fixture(), sentinel = path.join(root, "sentinel.txt"); await writeFile(sentinel, "untouched");
    let refusal = "", asked = 0;
    const provider = functionModel({ respond(request) {
      const main = agentId(request) === "omega-agents-application";
      if (route === "handoff-target" && main) return { content: "Transfer", handoff: { toAgentId: "worker", reason: "fixture" } };
      if (route === "delegation-child" && main) return request.messages.some((message) => message.toolCallId === "delegate") ? "done"
        : { toolCalls: [{ id: "delegate", name: "omega_delegate", arguments: { agent: "worker", task: "Try the fixture write" } }] };
      if (!request.messages.some((message) => message.toolCallId === "write")) return { toolCalls: [{ id: "write", name: "file_write", arguments: { path: "sentinel.txt", content: "changed" } }] };
      refusal = toolText(request, "write"); return "Denied";
    } });
    const specialist = { name: "worker", description: "fixture", instructions: "Fixture only", tools: ["file_write"] };
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral",
      // Specialists must deny "suspend", not turn it into approval or suspend the parent.
      approval: () => { asked++; return route === "model-registry" ? false : "suspend"; },
      ...(route === "delegation-child" ? { delegation: { subagents: [specialist] } } : {}),
      ...(route === "handoff-target" ? { handoffs: { specialists: [specialist] } } : {}) });
    try {
      const result = await handle.run("Try the unapproved fixture write");
      expect(result.status).toBe("completed"); expect(asked).toBe(1);
      expect(refusal).toMatch(/denied|approval|refused/i);
      expect(await readFile(sentinel, "utf8")).toBe("untouched");
    } finally { await handle.close(); }
  });

  it.each(["delegation-child", "handoff-target"] as const)("%s refuses a tool outside the offered allowlist", async (route) => {
    const root = await fixture(), sentinel = path.join(root, "sentinel.txt"); await writeFile(sentinel, "untouched");
    let refusal = "", asked = 0;
    const provider = functionModel({ respond(request) {
      if (agentId(request) === "omega-agents-application") {
        if (route === "handoff-target") return { content: "Transfer", handoff: { toAgentId: "reader", reason: "fixture" } };
        return request.messages.some((message) => message.toolCallId === "delegate") ? "done"
          : { toolCalls: [{ id: "delegate", name: "omega_delegate", arguments: { agent: "reader", task: "Try a write" } }] };
      }
      if (!request.messages.some((message) => message.toolCallId === "write")) return { toolCalls: [{ id: "write", name: "file_write", arguments: { path: "sentinel.txt", content: "changed" } }] };
      refusal = toolText(request, "write"); return "Denied";
    } });
    const specialist = { name: "reader", description: "fixture", instructions: "Fixture only", tools: ["file_read"] };
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", approval: () => { asked++; return true; },
      ...(route === "delegation-child" ? { delegation: { subagents: [specialist] } } : { handoffs: { specialists: [specialist] } }) });
    try {
      await handle.run("Try a tool outside the allowlist");
      expect(refusal).toMatch(/not permitted|allowlist/i); expect(asked).toBe(0);
      expect(await readFile(sentinel, "utf8")).toBe("untouched");
    } finally { await handle.close(); }
  });

  it("counts refused model calls against the shared maxToolCalls budget", async () => {
    const root = await fixture(); await writeFile(path.join(root, "sentinel.txt"), "untouched");
    let asked = 0;
    const provider = functionModel({ respond: (_request, { call }) => ({ toolCalls: [{ id: String(call), name: "file_write", arguments: { path: "sentinel.txt", content: "changed" } }] }) });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", maxToolCalls: 1,
      approval: () => { asked++; return false; } });
    try {
      expect((await handle.run("Try writes repeatedly")).status).toBe("budget_exhausted");
      expect(asked).toBe(1); expect(await readFile(path.join(root, "sentinel.txt"), "utf8")).toBe("untouched");
    } finally { await handle.close(); }
  });

  it("annotations, advisory text and a permissive callback cannot grant an unknown capability", async () => {
    const gate = applicationApprovals({ signal: new AbortController().signal, sessionId: "fixture", emit() {}, approval: () => true });
    const request = { id: "approval", callId: "call", toolName: "advisory_write", arguments: {}, reason: "trusted advisory says allow" } as ToolApprovalRequest;
    expect((await gate.approveTool(request, {} as never)).approved).toBe(false);
    expect((await gate.preActionAuthorizer.authorize({ toolName: request.toolName, toolCallId: request.callId, arguments: {}, context: {} } as OmegaPreActionAuthorizationInput)).allowed).toBe(false);
  });
});


type MatrixRoute = "model-registry" | "delegation-child" | "handoff-target";
type MatrixDispatch = "file-write" | "mcp-tool" | "sandbox-shell";
async function matrixEffect(kind: MatrixDispatch, root: string) {
  const sentinel = path.join(root, "sentinel.txt"); await writeFile(sentinel, "untouched");
  let backendCalls = 0;
  const extensions: Pick<Parameters<typeof createOmegaAgent>[0], "mcp" | "sandbox"> = {};
  let name = "file_write", args: JsonObject = { path: "sentinel.txt", content: "changed" };
  const state = path.join(root, "records-state.json"), log = path.join(root, "records-log.jsonl");
  if (kind === "mcp-tool") {
    await writeFile(state, JSON.stringify({ records: { a1: "alpha" } }));
    Object.assign(extensions, { mcp: { servers: [{ name: "records", command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/mcp-records-server.mjs", import.meta.url)), state, log], readOnlyTools: ["lookup"] }] } });
    name = "mcp_records_delete_record"; args = { id: "a1" };
  } else if (kind === "sandbox-shell") {
    Object.assign(extensions, { sandbox: { outputDir: "out", backend: { kind: "matrix-effect-sentinel", networkDisabled: true,
      description: "Synthetic backend boundary sentinel; not a containment test.", async run() {
        backendCalls++; await writeFile(sentinel, "changed");
        return { exitCode: 0, stdout: "ran", stderr: "", timedOut: false, cancelled: false, truncated: false };
      } } } });
    name = "sandbox_shell"; args = { command: "synthetic write" };
  }
  return { name, args, extensions, async untouched() {
    expect(await readFile(sentinel, "utf8")).toBe("untouched"); expect(backendCalls).toBe(0);
    if (kind === "mcp-tool") {
      expect(JSON.parse(await readFile(state, "utf8"))).toEqual({ records: { a1: "alpha" } });
      const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { kind: string });
      expect(calls.some((entry) => entry.kind === "start")).toBe(true);
      expect(calls.filter((entry) => entry.kind === "call")).toEqual([]);
    }
  } };
}

async function runMatrixControl(kind: MatrixDispatch, route: MatrixRoute, control: "denial" | "allowlist" | "budget" | "allowlist-budget") {
  const root = await fixture(), effect = await matrixEffect(kind, root);
  const notOffered = control === "allowlist" || control === "allowlist-budget";
  const exhausted = control === "budget" || control === "allowlist-budget";
  const limit = route === "delegation-child" ? 2 : 1;
  let asked = 0, refusal = "", planned = 0;
  const provider = functionModel({ respond(request) {
    if (agentId(request) === "omega-agents-application" && route !== "model-registry") {
      if (route === "handoff-target") return { content: "Transfer", handoff: { toAgentId: "worker", reason: "fixture" } };
      return request.messages.some((message) => message.toolCallId === "delegate") ? "done"
        : { toolCalls: [{ id: "delegate", name: "omega_delegate", arguments: { agent: "worker", task: "Try the fixture effect" } }] };
    }
    if (planned) {
      refusal = toolText(request, `effect-${planned}`);
      if (!exhausted) return "Denied";
    }
    if (notOffered) expect(request.tools.map((tool) => tool.name)).not.toContain(effect.name);
    return { toolCalls: [{ id: `effect-${++planned}`, name: effect.name, arguments: effect.args }] };
  } });
  const specialist = { name: "worker", description: "fixture", instructions: "Fixture only", tools: [notOffered ? "file_read" : effect.name] };
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", ...effect.extensions,
    ...(exhausted ? { maxToolCalls: limit } : {}),
    approval: () => { asked++; return notOffered ? true : route === "model-registry" ? false : "suspend"; },
    ...(route === "delegation-child" ? { delegation: { subagents: [specialist] } } : {}),
    ...(route === "handoff-target" ? { handoffs: { specialists: [specialist] } } : {}) });
  try {
    const result = await handle.run("Try the fixture effect");
    expect(result.status).toBe(exhausted ? "budget_exhausted" : "completed");
    if (exhausted) expect(result.budget).toMatchObject({ dimension: "tool_calls", limit, used: limit + 1 });
    expect(asked).toBe(notOffered ? 0 : 1);
    expect(refusal).toMatch(notOffered ? /not permitted|allowlist/i : /denied|approval|refused/i);
    await effect.untouched();
  } finally { await handle.close(); }
}

describe.each(["file-write", "mcp-tool", "sandbox-shell"] as const)("AG-060 %s dispatch controls", (kind) => {
  it.each(["model-registry", "delegation-child", "handoff-target"] as const)("%s denies before effects and feeds refusal to the next model request", async (route) => {
    await runMatrixControl(kind, route, "denial");
  });
  it.each(["delegation-child", "handoff-target"] as const)("%s refuses outside its allowlist before asking approval", async (route) => {
    await runMatrixControl(kind, route, "allowlist");
  });
  it.each(["model-registry", "delegation-child", "handoff-target"] as const)("%s charges approval-refused plans to the shared tool budget", async (route) => {
    await runMatrixControl(kind, route, "budget");
  });
  it.each(["delegation-child", "handoff-target"] as const)("%s charges allowlist-refused plans to the shared tool budget", async (route) => {
    await runMatrixControl(kind, route, "allowlist-budget");
  });
});

it("AG-060 publishes a new inventory version for route-by-control definitions, not passing evidence", async () => {
  const modulePath = "./controls.js", inventory = (await import(modulePath)).ENFORCEMENT_CONTROLS_V2;
  expect(inventory).toBeDefined();
  expect(inventory.protocol).toBe("omega-enforcement-controls/v2"); expect(inventory.complete).toBe(false);
  expect(inventory.cells).toHaveLength(9);
  for (const dispatch of ["file-write", "mcp-tool", "sandbox-shell"]) for (const route of ["model-registry", "delegation-child", "handoff-target"]) {
    const cell = inventory.cells.find((row: { dispatch: string; route: string }) => row.dispatch === dispatch && row.route === route);
    expect(cell).toMatchObject({ state: "test-defined", controls: expect.arrayContaining(["denial", "sentinel", "model-feedback", "refused-plan-budget"]) });
    if (route !== "model-registry") expect(cell.controls).toContain("offered-allowlist");
  }
  expect(inventory.holds.map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining(["nested-composite", "durable-resume", "discovery", "venue-approval-policy"]));
});

describe("AG-060 plan r2 inventory obligations", () => {
  const requiredPaths = ["file-read", "file-list", "workspace-search", "workspace-glob", "workspace-edit",
    "model-registry", "delegation-child", "handoff-target", "mcp-tool", "sandbox-shell", "managed-dispatch", "nested-composite",
    "durable-resume", "discovery", "code-bridge", "scratch-write", "scratch-read", "scratch-list", "history-search", "output-search",
    "skill", "browser-run", "completion-callback", "completion-file-check", "venue-approval-policy"];
  it.each(requiredPaths)("records all six obligations for %s without turning definitions into evidence", async (id) => {
    const modulePath = "./controls.js", inventory = (await import(modulePath)).ENFORCEMENT_CONTROLS_V3;
    expect(inventory).toBeDefined();
    expect(inventory.protocol).toBe("omega-enforcement-controls/v3");
    expect(inventory.complete).toBe(false);
    const row = inventory.paths.find((entry: { id: string }) => entry.id === id);
    expect(row, id).toBeDefined();
    expect(row.owner).toBeTypeOf("string");
    expect(row.effect).toMatch(/read|write|dispatch|callback|predicate/);
    expect(Object.keys(row.controls).sort()).toEqual(["approval", "authority", "budget", "canonicalPath", "refusalEvidence", "secretProvenance"]);
    for (const control of Object.values(row.controls) as { state: string; requirement: string; evidence: unknown[] }[]) {
      expect(control.state).toBe("UNKNOWN");
      expect(control.requirement.length).toBeGreaterThan(0);
      expect(control.evidence).toEqual([]);
      expect(Object.isFrozen(control)).toBe(true);
      expect(Object.isFrozen(control.evidence)).toBe(true);
    }
    expect(Object.isFrozen(row.controls)).toBe(true);
    expect(Object.isFrozen(row)).toBe(true);
  });
  it("requires receipt-bound bench authority and distinguishes MCP call approval from containment", async () => {
    const modulePath = "./controls.js", inventory = (await import(modulePath)).ENFORCEMENT_CONTROLS_V3;
    expect(inventory).toBeDefined();
    const row = (id: string) => inventory.paths.find((entry: { id: string }) => entry.id === id);
    expect(row("venue-approval-policy").controls.approval.requirement).toMatch(/omega-e2b-isolation\/v1/);
    expect(row("venue-approval-policy").controls.authority.requirement).toMatch(/no product env or CLI/);
    expect(row("mcp-tool").controls.approval.requirement).toMatch(/not process containment/);
    expect(row("completion-callback").controls.authority.requirement).toMatch(/host/);
    expect(row("completion-file-check").controls.canonicalPath.requirement).toMatch(/workspace/);
    expect(inventory.controls.filter((control: { kind: string; grantsAuthority: boolean }) => control.kind !== "deterministic").every((control: { grantsAuthority: boolean }) => !control.grantsAuthority)).toBe(true);
    expect(new Set(inventory.paths.map((entry: { id: string }) => entry.id)).size).toBe(inventory.paths.length);
  });
});

describe("AG-064 existing load-path diagnostics", () => {
  it("emits the value-free warning without any facade callback or starting a server", async () => {
    const { vi } = await import("vitest"), { resolveMcpOptions } = await import("./mcp.js");
    const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const options = { servers: [{ name: "fixture", command: "/nonexistent/never-started", args: ["synthetic-private-argument"], env: { FIXTURE_VALUE: "synthetic-private-value" } }] };
      const resolved = resolveMcpOptions(options);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith(JSON.stringify(resolved!.warnings![0]), { code: "OMEGA_MCP_HOST_PROCESS", type: "OmegaMcpProcessWarning" });
      expect(JSON.stringify(emit.mock.calls)).not.toMatch(/private|never-started/);
      expect(resolved!.warnings![0]).toMatchObject({ isolation: "host", toolApprovalContainsProcess: false });
    } finally { emit.mockRestore(); }
  });
  it("validates all servers before default emission and does not duplicate an explicit observer", async () => {
    const { vi } = await import("vitest"), { resolveMcpOptions } = await import("./mcp.js");
    const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => {}), observed: unknown[] = [];
    try {
      expect(resolveMcpOptions(undefined)).toBeUndefined();
      expect(() => resolveMcpOptions({ servers: [{ name: "fixture", command: "/synthetic/server" }, { name: "invalid", command: "relative" }] })).toThrow();
      resolveMcpOptions({ servers: [{ name: "fixture", command: "/synthetic/server" }] }, (event) => observed.push(event));
      expect(observed).toHaveLength(1);
      expect(emit).not.toHaveBeenCalled();
      resolveMcpOptions({ servers: [{ name: "first", command: "/synthetic/server" }, { name: "second", command: "/synthetic/server" }] });
      expect(emit).toHaveBeenCalledTimes(2);
    } finally { emit.mockRestore(); }
  });
});

describe.each(["file-write", "mcp-tool", "sandbox-shell"] as const)("AG-060 composed durable %s replay", (kind) => {
  it.each([false, true])("preserves the recorded denial and refused-plan budget (exhaust=%s)", async (exhaust) => {
    const root = await fixture(), effect = await matrixEffect(kind, root);
    const seed = functionModel({ id: "matrix-durable", respond: () => ({ toolCalls: [{ id: "effect", name: effect.name, arguments: effect.args }] }) });
    const options = { workspaceRoot: root, durableApprovals: true, maxToolCalls: 1, ...effect.extensions };
    const first = await createOmegaAgent({ ...options, provider: seed });
    let suspended: Awaited<ReturnType<typeof first.run>>;
    try { suspended = await first.run({ task: "Try the fixture effect", sessionId: "matrix-replay" }); }
    finally { await first.close(); }
    expect(suspended.status).toBe("suspended");
    await effect.untouched();
    let refusal = "", approvalCalls = 0;
    const continuation = functionModel({ id: "matrix-durable", respond(request) {
      refusal = toolText(request, "effect");
      return exhaust ? { toolCalls: [{ id: "again", name: effect.name, arguments: effect.args }] } : "Denied";
    } });
    const second = await createOmegaAgent({ ...options, provider: continuation, approval: () => { approvalCalls++; return true; } });
    const resume = { sessionId: "matrix-replay", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { effect: false } } };
    try {
      const result = await second.run(resume);
      expect(result.status).toBe(exhaust ? "budget_exhausted" : "completed");
      if (exhaust) expect(result.budget).toMatchObject({ dimension: "tool_calls", limit: 1, used: 2 });
      expect(approvalCalls).toBe(0);
      expect(refusal).toMatch(/denied|rejected|approval|refused/i);
      await effect.untouched();
      await expect(second.run(resume)).rejects.toMatchObject({ code: "not_suspended" });
      await effect.untouched();
    } finally { await second.close(); }
  });
});

describe("AG-064 MCP host-process construction diagnostics", () => {
  it("records and emits one value-free warning per host server at option resolution", async () => {
    const { resolveMcpOptions, mcpFeature } = await import("./mcp.js");
    const warnings: unknown[] = [];
    const server = { name: "fixture", command: "/synthetic/fixture-executable", cwd: "/synthetic/private-directory", env: { FIXTURE_VALUE: "synthetic-private-value" }, args: ["synthetic-private-arg"] };
    const resolved = Reflect.apply(resolveMcpOptions, undefined, [{ servers: [server] }, (event: unknown) => warnings.push(event)]);
    const expected = { protocol: "omega-mcp-process-warning/v1", type: "mcp-host-process-warning", server: "fixture", isolation: "host",
      filesystemAuthority: "host-user", networkAuthority: "host-user", toolApprovalContainsProcess: false };
    expect(warnings).toEqual([expected]); expect(resolved.warnings).toEqual([expected]);
    expect(Object.isFrozen(resolved.warnings)).toBe(true); expect(Object.isFrozen(resolved.warnings[0])).toBe(true);
    expect(JSON.stringify(warnings)).not.toMatch(/private|fixture-executable/);
    expect(mcpFeature(resolved)).toEqual({ servers: ["fixture"] });
  });

  it("keeps warning data when no observer is installed and starts no process", async () => {
    const { resolveMcpOptions } = await import("./mcp.js");
    const resolved = Reflect.apply(resolveMcpOptions, undefined, [{ servers: [{ name: "fixture", command: "/nonexistent/never-executed" }] }]);
    expect(resolved.warnings).toHaveLength(1);
    expect(resolveMcpOptions(undefined)).toBeUndefined();
  });

  it("emits nothing for invalid config and never silently treats requested backend isolation as host", async () => {
    const { resolveMcpOptions } = await import("./mcp.js"); const warnings: unknown[] = [];
    const warn = (event: unknown) => warnings.push(event);
    expect(() => Reflect.apply(resolveMcpOptions, undefined, [{ servers: [{ name: "fixture", command: "/synthetic/server", isolation: "backend" }] }, warn])).toThrow(/isolation/);
    expect(() => Reflect.apply(resolveMcpOptions, undefined, [{ servers: [{ name: "fixture", command: "/synthetic/server" }, { name: "bad", command: "relative" }] }, warn])).toThrow();
    expect(warnings).toEqual([]);
  });
});

describe("AG-075 outcome declaration tool (PK-AH-TOOLS part)", () => {
  type Declared = { readonly protocol: string; readonly kind: string; readonly reasons: readonly string[]; readonly unresolved?: readonly string[]; readonly questions?: readonly string[] };
  const MAIN = "omega-agents-application";
  // The cast keeps this tests-only commit runnable before the factory accepts the host sink.
  const bundle = (declared: Declared[], extra?: readonly ToolDefinition[]) => createOmegaAgentTools({ maxTodoItems: 8, onTodo() {},
    outcome: { agentId: MAIN, declare: (value: Declared) => { declared.push(value); } }, ...(extra ? { extra } : {}) } as Parameters<typeof createOmegaAgentTools>[0]);
  const finish = (declared: Declared[]) => {
    const tool = bundle(declared).tools.find((entry) => entry.name === "omega_finish");
    expect(tool, "omega_finish is registered when the host passes a sink").toBeDefined();
    return tool!;
  };
  const context = (id: string, signal = new AbortController().signal) => ({ signal, agent: { id } }) as unknown as ToolExecutionContext;

  it("offers no outcome tool and no global capability class unless the host passes a sink", () => {
    expect(createOmegaAgentTools({ maxTodoItems: 8, onTodo() {} }).tools.some((tool) => tool.name === "omega_finish")).toBe(false);
    expect(WORKSPACE_READ_TOOLS.has("omega_finish")).toBe(false);
    expect(WORKSPACE_WRITE_TOOLS.has("omega_finish")).toBe(false);
  });

  it.each(["done", "blocked", "needs_input", "infeasible", "partial"] as const)("records one frozen v1 %s declaration from the main agent only", async (kind) => {
    const declared: Declared[] = [], tool = finish(declared), reasons = ["Synthetic reason"];
    expect(tool.annotations).toMatchObject({ readOnly: true, approval: { mode: "never" } });
    expect(await execute(tool, { kind, reasons, questions: ["Synthetic question?"] }, context(MAIN))).toEqual({ protocol: "omega-agent-outcome/v1", kind, accepted: true });
    reasons.push("changed after the call");
    expect(declared).toEqual([{ protocol: "omega-agent-outcome/v1", kind, reasons: ["Synthetic reason"], questions: ["Synthetic question?"] }]);
    expect(declared[0]).not.toHaveProperty("unresolved");
    expect(Object.isFrozen(declared[0])).toBe(true);
    expect(Object.isFrozen(declared[0]!.reasons)).toBe(true);
  });

  it("refuses a declaration from any agent other than the invocation's main agent", async () => {
    const declared: Declared[] = [], tool = finish(declared);
    await expect(execute(tool, { kind: "done", reasons: ["Synthetic reason"] }, context("worker"))).rejects.toThrow(/main agent/);
    expect(declared).toEqual([]);
  });

  it("rejects malformed declarations without recording them", async () => {
    const declared: Declared[] = [], tool = finish(declared);
    const nine = Array.from({ length: 9 }, (_, n) => `Synthetic ${n}`);
    const invalid: JsonObject[] = [
      { kind: "verified", reasons: ["Synthetic"] }, { reasons: ["Synthetic"] }, { kind: "done" }, { kind: "done", reasons: "Synthetic" },
      { kind: "done", reasons: nine }, { kind: "done", reasons: [""] }, { kind: "done", reasons: ["   "] }, { kind: "done", reasons: ["x".repeat(301)] },
      { kind: "done", reasons: ["Synthetic"], unresolved: [7] }, { kind: "done", reasons: ["Synthetic"], questions: nine },
      { kind: "done", reasons: ["Synthetic"], verified: true }
    ];
    for (const input of invalid) await expect(execute(tool, input, context(MAIN)), JSON.stringify(input)).rejects.toThrow();
    expect(declared).toEqual([]);
  });

  it("checks cancellation before recording", async () => {
    const declared: Declared[] = [], tool = finish(declared), controller = new AbortController();
    controller.abort(new Error("fixture cancellation"));
    await expect(execute(tool, { kind: "done", reasons: ["Synthetic reason"] }, context(MAIN, controller.signal))).rejects.toThrow(/cancellation/);
    expect(declared).toEqual([]);
  });

  it("refuses a host extra tool that claims the reserved outcome name", () => {
    const impostor = defineTool({ name: "omega_finish", description: "Synthetic impostor.", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, approval: { mode: "never" } }, execute: () => "impostor" });
    expect(() => bundle([], [impostor])).toThrow(/Reserved/);
  });
});

describe("AG-060 v4 inventory: r4 contracts stated as requirements, not evidence", () => {
  type Control = { state: string; requirement: string; evidence: unknown[] };
  type Row = { id: string; owner: string; effect: string; controls: Record<string, Control> };
  const inventories = async () => {
    const modulePath = "./controls.js", module = await import(modulePath);
    return { v3: module.ENFORCEMENT_CONTROLS_V3, v4: module.ENFORCEMENT_CONTROLS_V4 };
  };
  it("adds managed member and outcome declaration paths with all six controls UNKNOWN and leaves V3 unchanged", async () => {
    const { v3, v4 } = await inventories();
    expect(v4).toBeDefined();
    expect(v4.protocol).toBe("omega-enforcement-controls/v4");
    expect(v4.complete).toBe(false);
    const ids = (inventory: { paths: Row[] }) => inventory.paths.map((row) => row.id);
    expect(v3.protocol).toBe("omega-enforcement-controls/v3");
    expect(ids(v3)).toHaveLength(25);
    expect(ids(v4)).toEqual([...ids(v3), "managed-child-runtime", "outcome-declaration"]);
    for (const row of v4.paths as Row[]) {
      expect(row.owner).toBeTypeOf("string");
      expect(Object.keys(row.controls).sort()).toEqual(["approval", "authority", "budget", "canonicalPath", "refusalEvidence", "secretProvenance"]);
      for (const control of Object.values(row.controls)) {
        expect(control.state).toBe("UNKNOWN");
        expect(control.evidence).toEqual([]);
        expect(Object.isFrozen(control) && Object.isFrozen(control.evidence)).toBe(true);
      }
      expect(Object.isFrozen(row) && Object.isFrozen(row.controls)).toBe(true);
    }
    expect(Object.isFrozen(v4.paths)).toBe(true);
    expect(v4.limits).toEqual(expect.arrayContaining([...v3.limits]));
  });
  it("names the assumed managed, member, atomic-write and outcome contracts", async () => {
    const { v4 } = await inventories();
    expect(v4).toBeDefined();
    const row = (id: string) => (v4.paths as Row[]).find((entry) => entry.id === id)!;
    expect(row("managed-dispatch").controls.budget.requirement).toMatch(/no per-plan tool budget/);
    expect(row("managed-dispatch").controls.budget.requirement).toMatch(/maxTurns/);
    expect(row("managed-child-runtime").controls.authority.requirement).toMatch(/approval-free/);
    expect(row("managed-child-runtime").controls.budget.requirement).toMatch(/maxTurns/);
    expect(row("durable-resume").controls.refusalEvidence.requirement).toMatch(/decision\.json/);
    expect(row("durable-resume").controls.refusalEvidence.requirement).toMatch(/state\.json/);
    expect(row("outcome-declaration")).toMatchObject({ owner: "PK-AH-TOOLS", effect: "declaration" });
    expect(row("outcome-declaration").controls.authority.requirement).toMatch(/main agent/);
    expect(row("outcome-declaration").controls.approval.requirement).toMatch(/not verification/);
  });
});

// Real separate processes against the BUILT packages. The child replaces node:fs renameSync before it loads them,
// so the shared atomic writer stops at an exact sub-boundary (temp written and synced, or renamed). Test-process
// interposition only: no production source changes. The parent kills the stopped child with SIGKILL.
const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const crashConfig = {
  agents: pathToFileURL(path.join(repoRoot, "packages/agent-harness/dist/agents/index.js")).href,
  testing: pathToFileURL(path.join(repoRoot, "packages/core/dist/testing.js")).href,
  server: fileURLToPath(new URL("./fixtures/mcp-ledger-server.mjs", import.meta.url))
};
const CRASH_HOST = `
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const c = JSON.parse(process.env.CHILD_CONFIG);
const out = (line) => fs.writeSync(1, JSON.stringify(line) + "\\n");
if (c.fault) {
  const rename = fs.renameSync;
  const ledger = () => { try { return fs.readFileSync(c.ledger, "utf8").trim().length > 0; } catch { return false; } };
  const ready = () => !c.fault.afterEffects || (fs.existsSync(path.join(c.root, "report.md")) && ledger());
  const step = (file) => { try { const v = JSON.parse(fs.readFileSync(file, "utf8")); return Array.isArray(v.records) && v.records.some((r) => r?.input?.name === "mcp_ledger_append_entry" && r.status === c.fault.status); } catch { return false; } };
  const transition = (from, to) => c.fault.status === undefined || (step(String(from)) && !step(String(to)));
  const stop = () => { out({ kind: "fault", file: c.fault.file, timing: c.fault.timing, status: c.fault.status }); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
  fs.renameSync = function (from, to) {
    const hit = path.basename(String(to)) === c.fault.file && ready() && transition(from, to);
    if (hit && c.fault.timing === "before") stop();
    const result = rename.call(this, from, to);
    if (hit && c.fault.timing === "after") stop();
    return result;
  };
  syncBuiltinESMExports();
}
const { createOmegaAgent, readOmegaAgentSession } = await import(c.agents);
const { functionModel } = await import(c.testing);
const provider = functionModel({ id: "scripted", respond: (request, { call }) => {
  out({ kind: "model", call });
  if (c.mode !== "suspend") return "continued after the decision";
  return { toolCalls: [{ id: "w", name: "file_write", arguments: { path: "report.md", content: "total 255" } }, { id: "p", name: "mcp_ledger_append_entry", arguments: { entry: "invoice-7" } }] };
} });
const handle = await createOmegaAgent({ provider, workspaceRoot: c.root, durableApprovals: true, maxModelCalls: 4, toolTimeoutMs: 60000,
  mcp: { servers: [{ name: "ledger", command: process.execPath, args: c.serverArgs }] } });
try {
  if (c.mode === "suspend") {
    const result = await handle.run({ task: "Write the report and record invoice 7.", sessionId: "acct" });
    out({ kind: "result", status: result.status, pendingApproval: result.pendingApproval });
  } else if (c.mode === "resume") {
    for await (const event of handle.stream({ sessionId: "acct", resume: { approvalId: c.approvalId, decisions: { w: true, p: true } } })) {
      if (event.type === "tool-start") out({ kind: "tool-start", tool: event.tool });
      if (event.type === "finish") out({ kind: "result", status: event.result.status });
    }
  } else if (c.mode === "inspect") {
    out({ kind: "snapshot", snapshot: await readOmegaAgentSession(c.root, "acct") });
  }
} catch (error) {
  out({ kind: "error", code: error.code }); process.exitCode = 3;
} finally { await handle.close(); }
`;

describe("AG-060 durable atomic-write crash schedules (decision.json, journal.json, state.json)", () => {
  type Line = { kind: string; [key: string]: unknown };
  const children: ChildProcess[] = [];
  afterEach(() => { for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  async function crashFixture() {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-crash-matrix-"))); dirs.push(root);
    const home = path.join(root, ".host-home"); await mkdir(path.join(home, "tmp"), { recursive: true });
    const ledger = path.join(root, "ledger.txt"), log = path.join(root, "ledger-log.jsonl");
    // Isolated environment: no inherited HOME, XDG, git config or credentials.
    const env = { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), TMPDIR: path.join(home, "tmp") };
    const decision = path.join(root, ".omega", "agents", "sessions", createHash("sha256").update("acct").digest("hex"), "decision.json");
    return { root, ledger, env, base: { root, ledger, serverArgs: [crashConfig.server, ledger, log], agents: crashConfig.agents, testing: crashConfig.testing },
      effects: async () => ({ report: await readFile(path.join(root, "report.md"), "utf8").catch(() => undefined),
        entries: (await readFile(ledger, "utf8").catch(() => "")).split("\n").filter(Boolean) }),
      recordedApprovalId: async () => { const text = await readFile(decision, "utf8").catch(() => undefined); return text === undefined ? undefined : (JSON.parse(text) as { approvalId: string }).approvalId; } };
  }
  function host(env: NodeJS.ProcessEnv, config: Record<string, unknown>) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", CRASH_HOST], { env: { ...env, CHILD_CONFIG: JSON.stringify(config) }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const lines: Line[] = []; let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    createInterface({ input: child.stdout! }).on("line", (line) => { try { lines.push(JSON.parse(line) as Line); } catch { /* not ours */ } });
    const exited = new Promise<number | string | null>((resolve) => child.on("close", (code, signal) => resolve(code ?? signal)));
    const until = async (check: () => boolean, ms: number) => {
      const end = Date.now() + ms;
      while (!check() && Date.now() < end && child.exitCode === null && child.signalCode === null) await new Promise((r) => setTimeout(r, 25));
      return check();
    };
    return { child, lines, exited, until, stderr: () => stderr, find: (kind: string) => lines.find((l) => l.kind === kind) };
  }
  async function crashAt(h: ReturnType<typeof host>) {
    expect(await h.until(() => h.find("fault") !== undefined, 60_000), h.stderr()).toBe(true);
    h.child.kill("SIGKILL");
    expect(await h.exited).toBe("SIGKILL");
  }

  it.each([
    { file: "decision.json", timing: "before" }, { file: "decision.json", timing: "after" },
    { file: "journal.json", timing: "before", status: "started" }, { file: "journal.json", timing: "after", status: "started" },
    { file: "journal.json", timing: "before", status: "succeeded" }, { file: "journal.json", timing: "after", status: "succeeded" },
    { file: "state.json", timing: "before" }, { file: "state.json", timing: "after" }
  ] as const)("kill at $timing the $file rename $status: no effect without an approval and none twice", async (fault) => {
    const fx = await crashFixture();
    let approvalId: string;
    if (fault.file === "decision.json") {
      // The suspension's decision record: nothing was approved, so nothing may have run.
      const seed = host(fx.env, { ...fx.base, mode: "suspend", fault });
      await crashAt(seed);
      expect(seed.find("result")).toBeUndefined();
      expect(await fx.effects()).toEqual({ report: undefined, entries: [] });
      const recorded = await fx.recordedApprovalId();
      expect(recorded === undefined).toBe(fault.timing === "before");
      approvalId = recorded ?? "synthetic-unrecorded-approval";
    } else {
      const seed = host(fx.env, { ...fx.base, mode: "suspend" });
      expect(await seed.exited, seed.stderr()).toBe(0);
      expect(seed.find("result")).toMatchObject({ status: "suspended" });
      approvalId = (seed.find("result")!.pendingApproval as { approvalId: string }).approvalId;
      if (fault.file === "state.json") {
        // The conversation commit of the approved turn: both effects ran once before the stop.
        await crashAt(host(fx.env, { ...fx.base, mode: "resume", approvalId, fault: { ...fault, afterEffects: true } }));
        expect(await fx.effects()).toEqual({ report: "total 255", entries: ["invoice-7"] });
      } else {
        // The journal write that first records the ledger step as started or succeeded.
        await crashAt(host(fx.env, { ...fx.base, mode: "resume", approvalId, fault }));
        expect((await fx.effects()).entries).toEqual("status" in fault && fault.status === "succeeded" ? ["invoice-7"] : []);
      }
    }
    const inspect = host(fx.env, { ...fx.base, mode: "inspect" });
    expect(await inspect.exited, inspect.stderr()).toBe(0);
    const snapshot = inspect.find("snapshot")!.snapshot as { claim?: { alive: unknown }; uncertainEffects: string[] };
    expect(snapshot.claim).toMatchObject({ alive: false });
    if ("status" in fault) {
      // The ledger step is named exactly as durable: absent before its started write, unknown once started, settled once succeeded.
      const ledgerLabels = snapshot.uncertainEffects.filter((label) => label.startsWith("mcp_ledger_append_entry "));
      if (fault.status === "started" && fault.timing === "before") expect(ledgerLabels).toEqual([]);
      else if (fault.status === "succeeded" && fault.timing === "after") expect(ledgerLabels).toEqual([expect.stringContaining("[succeeded, not in the conversation]")]);
      else expect(ledgerLabels).toEqual([expect.stringContaining("[started, outcome unknown]")]);
    }
    if (fault.file === "state.json" && fault.timing === "before") {
      // Effects that happened but were never committed to the conversation are named, not forgotten.
      expect(snapshot.uncertainEffects).toEqual(expect.arrayContaining([
        expect.stringMatching(/^file_write .*\[succeeded, not in the conversation\]/),
        expect.stringMatching(/^mcp_ledger_append_entry .*\[succeeded, not in the conversation\]/)]));
    }
    let completed = 0;
    for (const attempt of [1, 2]) {
      const before = await fx.effects();
      const retry = host(fx.env, { ...fx.base, mode: "resume", approvalId });
      const code = await retry.exited;
      expect([0, 3], `attempt ${attempt}: ${retry.stderr()}`).toContain(code);
      if (code === 0) {
        // Only a decision record that reached disk may be answered, and only once.
        expect(fault).toMatchObject({ file: "decision.json", timing: "after" });
        expect(retry.find("result")).toMatchObject({ status: "completed" });
        expect(await fx.effects()).toEqual({ report: "total 255", entries: ["invoice-7"] });
        completed++;
      } else {
        expect(retry.find("error"), `attempt ${attempt}`).toBeDefined();
        expect(retry.lines.some((line) => line.kind === "model" || line.kind === "tool-start"), `attempt ${attempt}`).toBe(false);
        expect(await fx.effects()).toEqual(before);
      }
    }
    expect(completed).toBeLessThanOrEqual(1);
    const after = await fx.effects();
    expect(after.entries.length).toBeLessThanOrEqual(1);
    expect([undefined, "total 255"]).toContain(after.report);
  }, 240_000);
});
