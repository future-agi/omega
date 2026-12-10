import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeFutureAgiTracing, withFileLock } from "@omega/core";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { memoryScopePaths, MemoryScopeStore, resolveMemoryOptions, createOmegaAgentMemoryGate } from "./memory.js";
import { ensureAgentsOmegaDirGitignore } from "./omega-dir-gitignore.js";
import { purgeOmegaAgentMemory, purgeOmegaAgentSession } from "./purge.js";
import { sessionPaths } from "./session-store.js";
import { dockerSandboxBackend } from "./sandbox-docker.js";

const dirs: string[] = [];
const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
delete gitEnv.GIT_DIR;
delete gitEnv.GIT_WORK_TREE;
delete gitEnv.GIT_INDEX_FILE;

afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-agents-local-data-"));
  dirs.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root, env: gitEnv });
  await writeFile(path.join(root, "README.md"), "# fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root, env: gitEnv });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "init"], { cwd: root, env: gitEnv });
  return root;
}

function status(root: string): string[] {
  return execFileSync("git", ["status", "--porcelain", "--ignored", "--untracked-files=all"], { cwd: root, env: gitEnv, encoding: "utf8" })
    .trim().split("\n").filter(Boolean);
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("Omega Agents local data safety", () => {
  it("creates the root ignore before the first named session and ignores session and memory state", async () => {
    const root = await workspace();
    const handle = await createOmegaAgent({ model: "echo", workspaceRoot: root });
    const result = await handle.run({ task: "hello", sessionId: "private" });
    await handle.close();
    expect(result.status).toBe("completed");

    const gate = createOmegaAgentMemoryGate([{ scope: "notes", sessionId: "private", rights: ["read", "write"] }]);
    const memory = await MemoryScopeStore.open(root, resolveMemoryOptions({ scope: "notes", gate })!, "private");
    await memory.remember("local only", [], "private");
    const ignores = readFileSync(path.join(root, ".omega", ".gitignore"), "utf8");
    expect(ignores).toContain("/agents/*");
    expect(ignores).toContain("!/agents/*.json");
    expect(status(root).filter((line) => !line.startsWith("!! .omega/")).filter((line) => line.includes(".omega"))).toEqual([]);
    expect(status(root)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^!! \.omega\/agents\/sessions\//),
      expect.stringMatching(/^!! \.omega\/agents\/memory\//)
    ]));
  });

  it("keeps direct AgentSpec definitions visible while private descendants stay ignored", async () => {
    const root = await workspace();
    await mkdir(path.join(root, ".omega", "agents", "sessions", "dead"), { recursive: true });
    await writeFile(path.join(root, ".omega", "agents", "reviewer.json"), "{\"id\":\"reviewer\"}\n");
    await writeFile(path.join(root, ".omega", "agents", "sessions", "dead", "state.json"), "{}\n");
    const handle = await createOmegaAgent({ model: "echo", workspaceRoot: root });
    await handle.run({ task: "backfill", sessionId: "backfill" });
    await handle.close();
    expect(status(root)).toContain("?? .omega/agents/reviewer.json");
    expect(status(root).some((line) => line.startsWith("!! .omega/agents/sessions/"))).toBe(true);
  });

  it("purges one session and one memory scope, leaving sibling data intact", async () => {
    const root = await workspace();
    const handle = await createOmegaAgent({ model: "echo", workspaceRoot: root });
    await handle.run({ task: "one", sessionId: "s1" });
    await handle.run({ task: "two", sessionId: "s2" });
    await handle.close();
    const gate = createOmegaAgentMemoryGate([{ scope: "notes", sessionId: "s1", rights: ["read", "write"] }]);
    const memory = await MemoryScopeStore.open(root, resolveMemoryOptions({ scope: "notes", gate })!, "s1");
    await memory.remember("secret", [], "s1");
    const result = await purgeOmegaAgentSession(root, "s1");
    expect(result.removed).toBe(true);
    expect(existsSync(sessionPaths(root, "s1").dir)).toBe(false);
    expect(existsSync(sessionPaths(root, "s2").dir)).toBe(true);
    const memoryResult = await purgeOmegaAgentMemory(root, "notes");
    expect(memoryResult.removed).toBe(true);
    expect(existsSync(memoryScopePaths(root, "notes").dir)).toBe(false);
    expect(existsSync(sessionPaths(root, "s2").dir)).toBe(true);
  });

  it("refuses to purge a live session claim and warns once for a tag-only image", async () => {
    const root = await workspace();
    const handle = await createOmegaAgent({ provider: functionModel({ respond: () => new Promise(() => undefined) }), workspaceRoot: root, maxDurationMs: 30_000 });
    const pending = handle.run({ task: "hold", sessionId: "busy" });
    for (let i = 0; i < 100 && !existsSync(sessionPaths(root, "busy").claim); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(purgeOmegaAgentSession(root, "busy")).rejects.toThrow(/busy/);
    await handle.close();
    await pending;

    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    dockerSandboxBackend({ image: "alpine:3.21" });
    dockerSandboxBackend({ image: "alpine@sha256:" + "a".repeat(64) });
    dockerSandboxBackend({ image: "alpine@sha256:" + "A".repeat(64) });
    expect(warning).toHaveBeenCalledTimes(2);
    expect(warning.mock.calls[0]?.[0]).toMatch(/tag-only/);
    expect(warning.mock.calls[1]?.[0]).toMatch(/tag-only/);
    warning.mockRestore();
  });

  it("repairs the generated legacy ignore file but preserves a user-edited file", async () => {
    const root = await workspace();
    const omega = path.join(root, ".omega");
    const legacy = [
      "# Written by Omega. Everything in .omega/ is private runtime state (chat transcripts, memory,",
      "# permissions, history, caches) and is ignored by default, so `git add -A` never commits it.",
      "# Shareable project files are re-included below. Omega never rewrites this file: edit it freely,",
      "# e.g. add `!/chat.config.json` to share the project chat config with your team.",
      "/*", "!/team-policy.md", "!/skills/", "!/agents/", "!/slash-commands/", "!/first-run.json",
      "!/first-run-evidence.json", "!/framework/", ""
    ].join("\n");
    await mkdir(omega, { recursive: true });
    await writeFile(path.join(omega, ".gitignore"), legacy);
    expect(await ensureAgentsOmegaDirGitignore(omega)).toBe(true);
    expect(readFileSync(path.join(omega, ".gitignore"), "utf8")).toContain("/agents/*");
    const mine = "# keep my rules\n";
    await writeFile(path.join(omega, ".gitignore"), mine);
    expect(await ensureAgentsOmegaDirGitignore(omega)).toBe(false);
    expect(readFileSync(path.join(omega, ".gitignore"), "utf8")).toBe(mine);
  });

  it("refuses a symlinked private directory chain before touching the victim workspace", async () => {
    const victim = await workspace();
    const alias = await workspace();
    const handle = await createOmegaAgent({ model: "echo", workspaceRoot: victim });
    await handle.run({ task: "keep", sessionId: "s1" });
    await handle.close();
    const gate = createOmegaAgentMemoryGate([{ scope: "notes", sessionId: "s1", rights: ["read", "write"] }]);
    const memory = await MemoryScopeStore.open(victim, resolveMemoryOptions({ scope: "notes", gate })!, "s1");
    await memory.remember("keep this", [], "s1");
    await symlink(path.join(victim, ".omega"), path.join(alias, ".omega"));
    await expect(purgeOmegaAgentSession(alias, "s1")).rejects.toThrow(/unsafe path/);
    await expect(purgeOmegaAgentMemory(alias, "notes")).rejects.toThrow(/unsafe path/);
    expect(existsSync(sessionPaths(victim, "s1").dir)).toBe(true);
    expect(existsSync(memoryScopePaths(victim, "notes").dir)).toBe(true);
  });

  it("serializes memory purge with a writer and takes over a stale writer lock", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ scope: "notes", sessionId: "s1", rights: ["read", "write"] }]);
    const memory = await MemoryScopeStore.open(root, resolveMemoryOptions({ scope: "notes", gate })!, "s1");
    await memory.remember("keep while the lock is held", [], "s1");
    const paths = memoryScopePaths(root, "notes");
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    const writer = withFileLock(paths.writeLock, async () => { entered(); await releasePromise; }, { timeoutMs: 2_000, staleMs: 120_000 });
    await enteredPromise;
    const pending = purgeOmegaAgentMemory(root, "notes");
    await pause(50);
    expect(existsSync(paths.dir)).toBe(true);
    release();
    await writer;
    await expect(pending).resolves.toMatchObject({ kind: "memory", name: "notes", removed: true });
    expect(existsSync(paths.dir)).toBe(false);

    const stale = "stale";
    const staleGate = createOmegaAgentMemoryGate([{ scope: stale, sessionId: "s1", rights: ["read", "write"] }]);
    const staleMemory = await MemoryScopeStore.open(root, resolveMemoryOptions({ scope: stale, gate: staleGate })!, "s1");
    await staleMemory.remember("remove me", [], "s1");
    const stalePaths = memoryScopePaths(root, stale);
    await writeFile(stalePaths.writeLock, JSON.stringify({ pid: 999_999, token: "crashed" }));
    const old = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await utimes(stalePaths.writeLock, old, old);
    await expect(purgeOmegaAgentMemory(root, stale)).resolves.toMatchObject({ removed: true });
  });

  it("exports opt-in traces and reports cumulative run, tool and refusal metrics", async () => {
    const root = await workspace();
    const posts: string[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => { posts.push(body); response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); });
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("trace server did not bind");
    try {
      const provider = scriptedModel({ turns: [
        { toolCalls: [
          { id: "read", name: "file_read", arguments: { path: "README.md" } },
          { id: "write", name: "file_write", arguments: { path: "blocked.txt", content: "not written" } }
        ] },
        "done"
      ] });
      const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => false, env: {
        OMEGA_AGENTS_TRACE: "fi", FI_API_KEY: "test-api-key", FI_SECRET_KEY: "test-secret-key",
        FI_BASE_URL: `http://127.0.0.1:${address.port}`
      } });
      const result = await handle.run({ task: "inspect", sessionId: "trace-session" });
      await handle.close();
      expect(result.metrics).toMatchObject({ runs: 1, modelCalls: 2, toolCalls: 2, approvals: 1, refusals: 1, budgetStops: 0 });
      await closeFutureAgiTracing();
      expect(posts.length).toBeGreaterThan(0);
      const spans = posts.flatMap((body) => (JSON.parse(body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ parentSpanId?: string; attributes: Array<{ key: string; value: { stringValue?: string; intValue?: number } }> }> }> }> }).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)));
      const attr = (span: { attributes: Array<{ key: string; value: { stringValue?: string; intValue?: number } }> }, key: string) => {
        const found = span.attributes.find((entry) => entry.key === key);
        return found?.value.stringValue ?? found?.value.intValue;
      };
      const rootSpan = spans.find((span) => span.parentSpanId === undefined);
      expect(rootSpan).toBeDefined();
      expect(attr(rootSpan!, "session.id")).toBe("trace-session");
      // The denied write is counted as a planned tool call but never executes, so only the read gets a tool span.
      expect(spans.filter((span) => attr(span, "gen_ai.operation.name") === "execute_tool")).toHaveLength(1);
    } finally {
      await closeFutureAgiTracing();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
