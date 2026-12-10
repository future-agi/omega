import { link, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "@omega/core";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { OMEGA_AGENTS_HELP, runOmegaAgentsCli } from "./cli.js";
import { listOmegaAgentMemory, memoryListLine } from "./memory-list.js";
import { createAgentWorkspace } from "./workspace.js";
import { sessionPaths } from "./session-store.js";
import type { OmegaAgentEvent, OmegaAgentInput, OmegaAgentRunResult } from "./types.js";

const dirs: string[] = [];
const columnDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (columnDescriptor) Object.defineProperty(process.stdout, "columns", columnDescriptor);
  else Reflect.deleteProperty(process.stdout, "columns");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function workspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-g6-")));
  dirs.push(root); return root;
}
async function collect(events: AsyncIterable<OmegaAgentEvent>) {
  const received: OmegaAgentEvent[] = [];
  for await (const event of events) received.push(event);
  return received;
}
async function cli(args: string[]) {
  let stdout = "", stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  try { return { code: await runOmegaAgentsCli(args), stdout, stderr }; }
  finally { out.mockRestore(); err.mockRestore(); }
}
const normalized = (value: string) => value.replace(/\s+/gu, " ").trim();
const columns = (width: number) => Object.defineProperty(process.stdout, "columns", { configurable: true, value: width });
const cells = (line: string) => Array.from(line).reduce((n, c) => n + (c.codePointAt(0)! > 0xff ? 2 : 1), 0);

describe("G6 AS-10 runtime input validation", () => {
  it.each(["run", "stream"] as const)("AS-10 %s rejects null and primitive inputs before effects with the existing task diagnostic", async (mode) => {
    const root = await workspace();
    const provider = scriptedModel({ turns: ["valid string", "valid object"] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: false });
    try {
      for (const bad of [null, undefined, 42, true, Symbol("input"), [], Object.assign([], { task: "not an object input" })]) {
        const work = mode === "run" ? handle.run(bad as unknown as OmegaAgentInput) : collect(handle.stream(bad as unknown as OmegaAgentInput));
        await expect(work).rejects.toThrow("task must be a non-empty string");
      }
      expect(provider.calls).toBe(0); expect(await readdir(root)).toEqual([]);
      expect((await handle.run("valid")).status).toBe("completed");
      expect((await handle.run({ task: "valid" })).status).toBe("completed");
      expect(provider.calls).toBe(2);
    } finally { await handle.close(); }
  });
});

describe("G6 AS-11 planned tool accounting", () => {
  it.each([false, true])("AS-11 counts an oversized first plan in result metrics and budget (stream=%s)", async (stream) => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [{ toolCalls: ["a", "b"].map((id) => ({ id, name: "file_write", arguments: { path: `${id}.txt`, content: "not admitted" } })) }, "not reached"] });
    const approve = vi.fn(() => true);
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: false, maxToolCalls: 1, approval: approve });
    try {
      const events = stream ? await collect(handle.stream("write")) : [];
      const result = stream ? (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result : await handle.run("write");
      expect(result).toMatchObject({ status: "budget_exhausted", toolCalls: 2, budget: { dimension: "tool_calls", limit: 1, used: 2 }, metrics: { toolCalls: 2 } });
      expect(handle.metrics.toolCalls).toBe(2); expect(approve).not.toHaveBeenCalled();
      expect(result.toolsUsed).toEqual([]); expect(provider.calls).toBe(1);
      expect((await readdir(root)).filter((p) => !p.startsWith("."))).toEqual([]);
      if (stream) expect(events.find((e) => e.type === "budget")).toMatchObject({ budget: result.budget });
    } finally { await handle.close(); }
  });
  it.each([false, true])("AS-11 counts a later rejected plan without executing it (stream=%s)", async (stream) => {
    const root = await workspace(); await writeFile(path.join(root, "input.txt"), "unchanged");
    const provider = scriptedModel({ turns: [
      { toolCalls: [{ id: "r", name: "file_read", arguments: { path: "input.txt" } }] },
      { toolCalls: ["a", "b"].map((id) => ({ id, name: "file_write", arguments: { path: `${id}.txt`, content: "not admitted" } })) }, "not reached"
    ] });
    const approve = vi.fn(() => true);
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: false, maxToolCalls: 2, approval: approve });
    try {
      const events = stream ? await collect(handle.stream("read then write")) : [];
      const result: OmegaAgentRunResult = stream ? (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result : await handle.run("read then write");
      expect(result).toMatchObject({ status: "budget_exhausted", toolCalls: 3, budget: { dimension: "tool_calls", limit: 2, used: 3 }, metrics: { toolCalls: 3 } });
      expect(result.toolsUsed).toEqual(["file_read"]); expect(approve).not.toHaveBeenCalled();
      expect(provider.calls).toBe(2); expect(await readFile(path.join(root, "input.txt"), "utf8")).toBe("unchanged");
      expect((await readdir(root)).filter((p) => !p.startsWith("."))).toEqual(["input.txt"]);
    } finally { await handle.close(); }
  });
});

describe("G6 AS-14 small history", () => {
  it("AS-14 small chat history answers across reopen without buying doomed summaries", async () => {
    const root = await workspace();
    const provider = functionModel({ respond: (request) => request.metadata?.purpose === "omega-agents-compaction" ? "SUMMARY: earlier questions answered; nothing pending." : "ok" });
    for (let i = 0; i < 6; i++) {
      const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: false, context: { compaction: { atMessages: 6, keepRecentMessages: 2 } } });
      try {
        const result = await handle.run({ task: `Q${i}`, sessionId: "tiny" });
        expect(result.status, `tiny continuation ${i}`).toBe("completed");
        expect(result.context).toMatchObject({ compactions: 0, summarizerCalls: 0 });
      } finally { await handle.close(); }
    }
    expect(provider.calls).toBe(6);
    const stored = JSON.parse(await readFile(sessionPaths(root, "tiny").state, "utf8"));
    expect(stored.history).toHaveLength(12);
    for (let i = 0; i < 6; i++) expect(stored.history.some((m: { content: string }) => m.content === `Q${i}`)).toBe(true);
  });
  it("AS-14 larger nonshrinking histories retain the bounded failure stop and committed bytes", async () => {
    const root = await workspace();
    const provider = functionModel({ respond: (request) => request.metadata?.purpose === "omega-agents-compaction" ? "z".repeat(6000) : "a".repeat(600) });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: false, context: { compaction: { atMessages: 6, keepRecentMessages: 2 } } });
    try {
      for (let i = 0; i < 3; i++) expect((await handle.run({ task: "u".repeat(600), sessionId: "large" })).status).toBe("completed");
      const before = JSON.parse(await readFile(sessionPaths(root, "large").state, "utf8")).history;
      const result = await handle.run({ task: "next", sessionId: "large" });
      expect(result.status).toBe("failed");
      expect(result.context?.refusal).toMatchObject({ reason: "consecutive_failures", summaryCalls: 2 });
      expect(JSON.parse(await readFile(sessionPaths(root, "large").state, "utf8")).history).toEqual(before);
    } finally { await handle.close(); }
  });
});

describe("G6 UX-027 memory workspace input", () => {
  it("UX-027 absent and nondirectory paths use the existing workspace refusal without creating anything", async () => {
    const root = await workspace(); await writeFile(path.join(root, "ordinary.txt"), "unchanged");
    for (const target of [path.join(root, "missing"), path.join(root, "ordinary.txt"), path.join(root, "ordinary.txt", "child")]) {
      await expect(listOmegaAgentMemory(target)).rejects.toThrow("Memory list refused: workspace must be an existing directory; nothing was changed");
      const result = await cli(["memory", "list", "--workspace", target]);
      expect(result.code).toBe(2); expect(result.stdout).toBe("");
      expect(result.stderr).toContain("workspace must be an existing directory");
      expect(result.stderr).not.toContain(root); expect(result.stderr).not.toMatch(/ENOENT|ENOTDIR|realpath/);
    }
    expect(await readdir(root)).toEqual(["ordinary.txt"]);
    expect(await readFile(path.join(root, "ordinary.txt"), "utf8")).toBe("unchanged");
  });
});

for (const width of [50, 60, 80]) for (const color of [false, true]) {
  describe(`G6 presentation width=${width} color=${color}`, () => {
    it("UX-016 marks hidden suffixes and separates metadata without terminal controls", () => {
      columns(width); vi.stubEnv("NO_COLOR", color ? "" : "1"); vi.stubEnv("FORCE_COLOR", color ? "1" : "0");
      const prefix = "Always inspect the workspace before proceeding. ".repeat(3);
      const note = { id: "fixture-note", createdAt: "2026-01-01T00:00:00.000Z", metadata: {}, content: `${prefix}ONLY_AFTER_REVIEW\u001b[2J\nvisible` };
      const before = JSON.stringify(note);
      const one = memoryListLine(note), two = memoryListLine({ ...note, content: `${prefix}NEVER_WITHOUT_REVIEW` });
      expect(normalized(one)).toContain(`[… ${note.content.length - 80} chars elided (${note.id}) …]`);
      expect(normalized(two)).toContain(`[… ${(prefix + "NEVER_WITHOUT_REVIEW").length - 80} chars elided (${note.id}) …]`);
      expect(one).not.toBe(two); expect(one).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/u);
      expect(one.split("\n").every((line) => cells(line) <= width)).toBe(true);
      expect(one.indexOf("Always")).toBeLessThan(one.indexOf("fixture-note"));
      expect(normalized(one)).toContain("sources: -"); expect(JSON.stringify(note)).toBe(before);
    });
    it("UX-028 contextual help leads with the requested command and retains every existing word", async () => {
      columns(width); vi.stubEnv("NO_COLOR", color ? "" : "1"); vi.stubEnv("FORCE_COLOR", color ? "1" : "0");
      for (const command of [[], ["run"], ["memory", "list"], ["purge"]]) {
        const result = await cli([...command, "--help"]);
        expect(result.code).toBe(0); expect(result.stderr).toBe("");
        expect(result.stdout.split("\n").every((line) => cells(line) <= width)).toBe(true);
        expect(result.stdout).not.toContain("\u001b");
        expect(result.stdout.trim().split(/\s+/u).sort()).toEqual(OMEGA_AGENTS_HELP.trim().split(/\s+/u).sort());
        const output = normalized(result.stdout);
        if (command[0] === "memory") expect(output.indexOf("omega agents memory list")).toBeLessThan(output.indexOf("omega-agents run"));
        if (command[0] === "purge") expect(output.indexOf("omega agents purge")).toBeLessThan(output.indexOf("omega-agents run"));
      }
    });
  });
}


describe("G6 AS-08 incompatible durability", () => {
  it("AS-08 refuses durable approvals with ephemeral storage before workspace or provider setup", async () => {
    await expect(createOmegaAgent({ model: "echo", workspaceRoot: "/g6-must-not-open", persistence: "ephemeral", durableApprovals: true }))
      .rejects.toThrow("Ephemeral mode never suspends, resumes or reconciles a durable session.");
    const root = await workspace();
    const handle = await createOmegaAgent({ model: "echo", workspaceRoot: root, persistence: "ephemeral", durableApprovals: false });
    try { expect((await handle.run("ok")).status).toBe("completed"); expect(await readdir(root)).toEqual([]); }
    finally { await handle.close(); }
    const local = await createOmegaAgent({ model: "echo", workspaceRoot: root, durableApprovals: true, memory: false });
    try { expect(local.capabilities.find((c) => c.name === "checkpoint and approval recovery")?.status).toBe("configured"); }
    finally { await local.close(); }
  });
});

describe("G6 AS-05 link refusals and AS-12 safe IO diagnostics", () => {
  it("AS-05 root hardlink search names a relative location while preserving fail-closed access", async () => {
    const root = await workspace(); await writeFile(path.join(root, "ordinary.txt"), "Friday");
    await link(path.join(root, "ordinary.txt"), path.join(root, "alias.txt"));
    const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "search", name: "workspace_search", arguments: { query: "Friday" } }] }, "refused"] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: false });
    try {
      const events = await collect(handle.stream("search"));
      const result = events.find((e) => e.type === "tool-result") as Extract<OmegaAgentEvent, { type: "tool-result" }>;
      expect(result.ok).toBe(false);
      const error = (result.result as { error: string }).error;
      expect(error).toContain("Workspace link traversal refused");
      expect(error).toMatch(/(?:ordinary|alias)\.txt/); expect(error).not.toContain(root);
      expect(await readFile(path.join(root, "ordinary.txt"), "utf8")).toBe("Friday");
    } finally { await handle.close(); }
  });
  it("AS-05 internal symlink remains unreadable and ordinary files remain readable", async () => {
    const root = await workspace(); await writeFile(path.join(root, "ordinary.txt"), "Friday");
    await symlink("ordinary.txt", path.join(root, "alias.txt"));
    const sandbox = createAgentWorkspace(root, new AbortController().signal);
    await expect(sandbox.readFile("alias.txt")).rejects.toThrow(/Workspace link traversal refused[\s\S]*alias\.txt/);
    expect(await sandbox.readFile("ordinary.txt")).toBe("Friday");
    expect((await sandbox.listEntries!(".")).map((e) => e.name)).toEqual(["ordinary.txt"]);
  });
  it("AS-12 missing file_read names only the relative path in the model-visible result", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "missing", name: "file_read", arguments: { path: "absent.txt" } }] }, "missing"] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: false });
    try {
      const events = await collect(handle.stream("read"));
      const result = events.find((e) => e.type === "tool-result") as Extract<OmegaAgentEvent, { type: "tool-result" }>;
      expect(result.ok).toBe(false);
      const error = (result.result as { error: string }).error;
      expect(error).toContain("absent.txt"); expect(error).toContain("ENOENT"); expect(error).not.toContain(root);
      const toolMessages = provider.requests.flatMap((r) => r.messages.filter((m) => m.role === "tool"));
      expect(JSON.stringify(toolMessages)).not.toContain(root);
    } finally { await handle.close(); }
  });
  it("AS-12 read races preserve errno while withholding the absolute native path", async () => {
    const root = await workspace(); await writeFile(path.join(root, "ordinary.txt"), "Friday");
    const native = Object.assign(new Error(`ENOENT: no such file or directory, open '${root}/ordinary.txt'`), { code: "ENOENT", path: `${root}/ordinary.txt`, syscall: "open" });
    vi.spyOn(LocalSandbox.prototype, "readFileBytes").mockRejectedValue(native);
    const sandbox = createAgentWorkspace(root, new AbortController().signal);
    const error = await sandbox.readFile("ordinary.txt").catch((e: unknown) => e) as NodeJS.ErrnoException;
    expect(error.code).toBe("ENOENT"); expect(error.message).toContain("ordinary.txt"); expect(error.message).not.toContain(root);
    expect(error.path).toBe(`${root}/ordinary.txt`);
  });
});
