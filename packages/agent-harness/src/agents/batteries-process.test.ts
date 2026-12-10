import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { memoryScopePaths } from "./memory.js";
import { sessionPaths } from "./session-store.js";

// Real spawned processes against the BUILT packages, with deterministic in-process function models only.
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const agents = pathToFileURL(path.join(repo, "packages/agent-harness/dist/agents/index.js")).href;
const testing = pathToFileURL(path.join(repo, "packages/core/dist/testing.js")).href;
const CHILD = `
import { createOmegaAgent, createOmegaAgentMemoryGate } from ${JSON.stringify(agents)};
import { functionModel } from ${JSON.stringify(testing)};
const { mode, root, sessionId, grants, query } = JSON.parse(process.env.CHILD_CONFIG);
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const call = (id, name, args) => ({ id, name, arguments: args });
const isSummary = (request) => request.metadata?.purpose === "omega-agents-compaction";
const toolText = (request, id) => String(request.messages.find((m) => m.role === "tool" && m.toolCallId === id)?.content ?? "");
let turn = 0;
const respond = {
  "compact-record": (request) => isSummary(request) ? "SUMMARY: facts 0..3 were read in process A"
    : turn < 8 ? { toolCalls: [call("r" + turn, "file_read", { path: "f" + (turn++) + ".txt" })] } : "done",
  "compact-recall": (request) => { out({ kind: "request", summary: isSummary(request), messages: request.messages }); return "recalled"; },
  "offload-record": (request, { call: n }) => n === 1 ? { toolCalls: [call("read", "file_read", { path: "big.txt" })] } : "stored",
  "offload-expand": (request, { call: n }) => {
    if (n === 1) { const id = /omega_expand \\{\\\\?"id\\\\?":\\\\?"(o[0-9a-f]{12})/.exec(JSON.stringify(request.messages))?.[1]; out({ kind: "id", id }); return { toolCalls: [call("x", "omega_expand", { id })] }; }
    out({ kind: "tool", content: toolText(request, "x") }); return "expanded";
  },
  "memory-write": (request, { call: n }) => n === 1 ? { toolCalls: [call("w", "memory_remember", { content: "the vault code is 7421" })] } : "remembered",
  "memory-fill": (request, { call: n }) => {
    if (n > 1) out({ kind: "tool", content: toolText(request, "f" + (n - 1)) });
    return n <= 3 ? { toolCalls: [call("f" + n, "memory_remember", { content: "N" + sessionId + n + " " + "\u8bb0\u5fc6\u6d4b\u8bd5\u5185\u5bb9\u6570\u636e".repeat(249) })] } : "filled";
  },
  "memory-recall": (request, { call: n }) => {
    if (n === 1) return { toolCalls: [call("q", "memory_recall", { query: query ?? "vault code" })] };
    out({ kind: "tool", content: toolText(request, "q") }); return "recalled";
  },
  "memory-seed": (request, { call: n }) => n === 1
    ? { toolCalls: Array.from({ length: 10 }, (_, i) => call("s" + i, "memory_remember", { content: "SEED-" + i + " " + "a".repeat(1990) })) } : "seeded",
  "memory-phantom": (request, { call: n }) => {
    if (n === 1) return { toolCalls: [call("w", "memory_remember", { content: "EFBIG-NOTE-7373 the release freeze starts Monday" })] };
    out({ kind: "tool", content: toolText(request, n === 2 ? "w" : "q") });
    return n === 2 ? { toolCalls: [call("q", "memory_recall", { query: "EFBIG-NOTE-7373 release freeze", limit: 1 })] } : "Stored and verified.";
  }
}[mode];
const context = mode.startsWith("compact") ? { compaction: { atMessages: 12, keepRecentMessages: 4 } } : mode.startsWith("offload") ? { offload: { atChars: 2000 } } : undefined;
const memory = mode.startsWith("memory") ? { scope: "project", gate: createOmegaAgentMemoryGate(grants), ...(mode === "memory-fill" ? { maxBytes: 64000 } : {}) } : undefined;
const handle = await createOmegaAgent({ provider: functionModel({ respond }), workspaceRoot: root, approval: () => true,
  ...(context ? { context } : {}), ...(memory ? { memory } : {}) });
try {
  let result;
  for await (const event of handle.stream({ task: "Work on the facts.", sessionId })) {
    if (event.type === "memory") out({ kind: "memory", action: event.action, allowed: event.allowed });
    if (event.type === "finish") result = event.result;
  }
  out({ kind: "result", status: result.status, session: result.session, context: result.context, modelCalls: result.modelCalls });
} catch (error) {
  out({ kind: "error", name: error.name, code: error.code, message: error.message }); process.exitCode = 3;
} finally { await handle.close(); }
`;

type Line = { kind: string; [key: string]: unknown };
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function workspace(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-batteries-proc-"))); dirs.push(dir);
  for (let i = 0; i < 8; i++) await writeFile(path.join(dir, `f${i}.txt`), `fact-${i}=${"x".repeat(20)}${i}\n`);
  await writeFile(path.join(dir, "big.txt"), Array.from({ length: 400 }, (_, i) => `line ${i}: ${i === 200 ? "MIDDLE-NEEDLE-4471" : "filler text"}`).join("\n"));
  return dir;
}
async function isolatedEnv(): Promise<NodeJS.ProcessEnv> {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "omega-batteries-home-"))); dirs.push(home); await mkdir(path.join(home, "tmp"));
  return { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), TMPDIR: path.join(home, "tmp") };
}
/** `fileLimitBlocks`: the child runs under `ulimit -f` with SIGXFSZ ignored, so a write past the limit fails EFBIG. */
async function child(env: NodeJS.ProcessEnv, config: Record<string, unknown>, fileLimitBlocks?: number): Promise<{ code: number | null; lines: Line[]; stderr: string }> {
  const node = [process.execPath, "--input-type=module", "-e", CHILD];
  const [command, ...args] = fileLimitBlocks === undefined ? node : ["/bin/sh", "-c", `trap "" XFSZ && ulimit -f ${fileLimitBlocks} && exec "$0" "$@"`, ...node];
  const proc = spawn(command!, args, { env: { ...env, CHILD_CONFIG: JSON.stringify(config) }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(proc);
  const lines: Line[] = []; let stderr = "";
  proc.stderr!.on("data", (chunk) => { stderr += String(chunk); });
  createInterface({ input: proc.stdout! }).on("line", (line) => lines.push(JSON.parse(line) as Line));
  const code = await new Promise<number | null>((resolve) => proc.on("exit", resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return { code, lines, stderr };
}
const result = (lines: Line[]) => lines.find((line) => line.kind === "result");

describe("Omega Agents batteries across real processes (Phase 2b)", () => {
  it("process B receives process A's COMPACTED history as its first request; the raw older turns are gone", async () => {
    const env = await isolatedEnv(); const root = await workspace();
    const a = await child(env, { mode: "compact-record", root, sessionId: "long" });
    expect(a.code).toBe(0);
    expect(result(a.lines)).toMatchObject({ status: "completed", session: { durable: true }, context: { compactions: 1, summarizerCalls: 1 } });
    const stored = JSON.parse(await readFile(sessionPaths(root, "long").state, "utf8"));
    expect(stored.protocol).toBe("omega-agents-session-batteries/v1"); expect(stored.history[0].pinned).toBe(true);
    const b = await child(env, { mode: "compact-recall", root, sessionId: "long" });
    expect(b.code).toBe(0);
    const first = b.lines.find((line) => line.kind === "request")!;
    expect(first.summary).toBe(false);
    const messages = first.messages as Array<{ role: string; content: string; metadata?: Record<string, unknown> }>;
    expect(messages[1]).toMatchObject({ role: "user", metadata: { omegaContextPinned: true } });
    expect(messages[1]!.content).toContain("SUMMARY: facts 0..3 were read in process A");
    expect(JSON.stringify(messages)).not.toContain("fact-0="); expect(JSON.stringify(messages)).toContain("fact-7=");
    expect(result(b.lines)).toMatchObject({ status: "completed", session: { durable: true, restoredMessages: stored.history.length } });
  }, 30_000);

  it("an output offloaded in process A is retrieved by id in process B after the restart", async () => {
    const env = await isolatedEnv(); const root = await workspace();
    const a = await child(env, { mode: "offload-record", root, sessionId: "keep" });
    expect(a.code).toBe(0); expect(result(a.lines)).toMatchObject({ status: "completed", context: { offloaded: 1 } });
    expect(await readFile(sessionPaths(root, "keep").state, "utf8")).not.toContain("MIDDLE-NEEDLE");
    const b = await child(env, { mode: "offload-expand", root, sessionId: "keep" });
    expect(b.code).toBe(0);
    expect(b.lines.find((line) => line.kind === "id")?.id).toMatch(/^o[0-9a-f]{12}$/);
    expect(String(b.lines.find((line) => line.kind === "tool")?.content)).toContain("MIDDLE-NEEDLE-4471");
  }, 30_000);

  it("memory written by session A is recalled by a granted session B in another process; not by an ungranted session or another workspace", async () => {
    const env = await isolatedEnv(); const root = await workspace(), other = await workspace();
    const grants = [{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }, { sessionId: "beta", scope: "project", rights: ["read"] }];
    const a = await child(env, { mode: "memory-write", root, sessionId: "alpha", grants });
    expect(a.code).toBe(0); expect(a.lines).toContainEqual({ kind: "memory", action: "write", allowed: true });
    const b = await child(env, { mode: "memory-recall", root, sessionId: "beta", grants });
    expect(String(b.lines.find((line) => line.kind === "tool")?.content)).toContain("the vault code is 7421");
    const gamma = await child(env, { mode: "memory-recall", root, sessionId: "gamma", grants });
    expect(String(gamma.lines.find((line) => line.kind === "tool")?.content)).toMatch(/Memory recall denied/);
    expect(gamma.lines).toContainEqual({ kind: "memory", action: "recall", allowed: false });
    const elsewhere = await child(env, { mode: "memory-recall", root: other, sessionId: "beta", grants });
    expect(String(elsewhere.lines.find((line) => line.kind === "tool")?.content)).toBe('{"scope":"project","results":[]}');
  }, 30_000);

  it("concurrent writer processes near memory.maxBytes store only what fits; the scope stays under the cap", async () => {
    const env = await isolatedEnv(); const root = await workspace();
    const sessions = ["p1", "p2", "p3"];
    const grants = sessions.map((sessionId) => ({ sessionId, scope: "project", rights: ["read", "write"] }));
    const runs = await Promise.all(sessions.map((sessionId) => child(env, { mode: "memory-fill", root, sessionId, grants })));
    for (const run of runs) expect(run.code, run.stderr).toBe(0);
    const outcomes = runs.flatMap((run) => run.lines.filter((line) => line.kind === "tool").map((line) => String(line.content)));
    expect(outcomes).toHaveLength(9);
    expect(outcomes.filter((text) => /"stored":true/.test(text))).toHaveLength(4);
    expect(outcomes.filter((text) => /above memory\.maxBytes 64000; nothing was written/.test(text))).toHaveLength(5);
    expect((await stat(memoryScopePaths(root, "project").records)).size).toBeLessThanOrEqual(64_000);
  }, 30_000);

  it.skipIf(process.platform === "win32")("a memory write that fails with a real I/O error (EFBIG) is not recalled as stored, in that run or the next, and its run is not completed", async () => {
    const env = await isolatedEnv(); const root = await workspace();
    const grants = [{ sessionId: "seed", scope: "project", rights: ["write"] }, { sessionId: "alpha", scope: "project", rights: ["read", "write"] }, { sessionId: "beta", scope: "project", rights: ["read"] }];
    // The seed's tool arguments alone exceed 12 KiB. Continuing that session under the limit would
    // fail its opening marker write, before memory_remember runs. Use a fresh, small writer session.
    const seed = await child(env, { mode: "memory-seed", root, sessionId: "seed", grants });
    expect(seed.code, seed.stderr).toBe(0);
    const records = memoryScopePaths(root, "project").records, before = await readFile(records, "utf8");
    // `ulimit -f 24` is 12 KiB (512-byte blocks) or 24 KiB (1024-byte blocks): memory.json is above both, session state below.
    expect(Buffer.byteLength(before)).toBeGreaterThan(32 * 1024);
    const run = await child(env, { mode: "memory-phantom", root, sessionId: "alpha", grants }, 24);
    expect(run.code, JSON.stringify(run)).toBe(0);
    // The outcome itself fits even the smaller shell limit; only the memory document exceeds it.
    expect((await stat(sessionPaths(root, "alpha").state)).size).toBeLessThan(24 * 512);
    // Its outcome is unknown, so the run is not completed and the session names the uncommitted write.
    expect(result(run.lines)).toMatchObject({ status: "failed", session: { durable: true, execution: "interrupted", uncommittedTools: ["memory_remember:w"] } });
    const [written, recalled] = run.lines.filter((line) => line.kind === "tool").map((line) => String(line.content));
    expect(written).toMatch(/the write did not complete \(EFBIG\); it may or may not have been stored/);
    expect(written).not.toContain(".omega"); expect(written).not.toContain(root);
    expect(recalled).toMatch(/^\{"scope":"project","results":\[/);
    expect(recalled).not.toContain("EFBIG-NOTE-7373");
    expect(await readFile(records, "utf8")).toBe(before);
    const refused = await child(env, { mode: "memory-recall", root, sessionId: "alpha", grants, query: "EFBIG-NOTE-7373 release freeze" });
    expect(refused.lines.find((line) => line.kind === "error")).toMatchObject({ code: "interrupted" });
    const next = await child(env, { mode: "memory-recall", root, sessionId: "beta", grants, query: "EFBIG-NOTE-7373 release freeze" });
    expect(next.code, next.stderr).toBe(0);
    const later = String(next.lines.find((line) => line.kind === "tool")?.content);
    expect(later).toMatch(/^\{"scope":"project","results":\[/); expect(later).not.toContain("EFBIG-NOTE-7373");
  }, 30_000);
});
