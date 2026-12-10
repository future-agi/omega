import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { memoryScopePaths } from "./memory.js";
import { sessionPaths } from "./session-store.js";

// The memory write fault matrix (Phase 2b redesign). Every case runs real, separate Node processes against
// the BUILT packages with deterministic function models only; failures are real (a held or crashed store
// lock, `ulimit -f` with SIGXFSZ ignored for EFBIG, cancel, the run deadline, core's tool timeout).
// The invariant each case checks:
//   I1 every id a recall returns, and every "stored", is on disk at that moment;
//   I2 a write whose outcome is unknown is never reported as stored: the run is not `completed`, and the
//      session is `interrupted` naming the call, so the next run sees the truth instead of a clean session;
//   I3 no write outlives its run: the store lock wait stops at the tool timeout, cancel or deadline.
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const agents = pathToFileURL(path.join(repo, "packages/agent-harness/dist/agents/index.js")).href;
const testing = pathToFileURL(path.join(repo, "packages/core/dist/testing.js")).href;
const core = pathToFileURL(path.join(repo, "packages/core/dist/index.js")).href;
const CHILD = `
import { createOmegaAgent, createOmegaAgentMemoryGate } from ${JSON.stringify(agents)};
import { functionModel } from ${JSON.stringify(testing)};
const config = JSON.parse(process.env.CHILD_CONFIG);
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const seen = new Set();
let calls = 0;
const respond = async (request) => {
  for (const m of request.messages) if (m.role === "tool" && !seen.has(m.toolCallId)) { seen.add(m.toolCallId); out({ kind: "tool", id: m.toolCallId, content: String(m.content) }); }
  const turn = config.plan[calls++] ?? { say: "PLAN-EXHAUSTED" };
  if (turn.waitMs) await new Promise((resolve) => setTimeout(resolve, turn.waitMs));
  if (turn.say !== undefined) return turn.say;
  return { toolCalls: turn.calls.map(([id, name, args]) => ({ id, name, arguments: args })) };
};
const stop = new AbortController();
let abortAt;
// The test cancels with SIGUSR2 once the write is waiting for the store lock.
process.on("SIGUSR2", () => { abortAt = Date.now(); stop.abort(new Error("canceled by the test")); });
const handle = await createOmegaAgent({ provider: functionModel({ respond }), workspaceRoot: config.root, approval: () => true, maxToolCalls: 50,
  memory: { scope: "proj", gate: createOmegaAgentMemoryGate(config.grants) }, ...(config.options ?? {}) });
try {
  let result;
  for await (const event of handle.stream({ task: "Use memory.", sessionId: config.sessionId, signal: stop.signal })) {
    if (event.type === "memory") out({ kind: "memory", action: event.action, allowed: event.allowed, ids: event.ids });
    if (event.type === "finish") result = event.result;
  }
  out({ kind: "result", status: result.status, error: result.error, output: result.output, session: result.session, budget: result.budget, calls,
    settleAfterAbortMs: abortAt === undefined ? null : Date.now() - abortAt });
} catch (error) {
  out({ kind: "error", code: error.code, message: error.message, calls }); process.exitCode = 3;
} finally { await handle.close(); }
`;
/** A real store writer, SIGKILLed by the test while it holds the store lock (its lock file stays behind). */
const HOLDER = `
import { writeFileExclusively } from ${JSON.stringify(core)};
await writeFileExclusively(process.argv[1], () => { process.stdout.write("holding\\n"); return new Promise(() => {}); });
`;

type Line = { kind: string; [key: string]: unknown };
type Run = { code: number | null; lines: Line[]; stderr: string; resultAt?: number; exitAt: number };
const dirs: string[] = [];
const children: ChildProcess[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function temp(prefix: string): Promise<string> { const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix))); dirs.push(dir); return dir; }
async function isolatedEnv(): Promise<NodeJS.ProcessEnv> {
  const home = await temp("omega-fault-home-"); await mkdir(path.join(home, "tmp"));
  return { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), TMPDIR: path.join(home, "tmp") };
}
const grants = ["S", "A", "B", "R"].map((sessionId) => ({ sessionId, scope: "proj", rights: sessionId === "R" ? ["read"] : ["read", "write"] }));
type Config = { root: string; sessionId: string; plan: unknown[]; options?: Record<string, unknown> };

/** `fileLimitBlocks`: `ulimit -f` with SIGXFSZ ignored, so a write past it fails EFBIG. `onLine` sees each line as it arrives. */
function launch(env: NodeJS.ProcessEnv, config: Config, opts: { fileLimitBlocks?: number; onLine?: (line: Line) => void; onSpawn?: (child: ChildProcess) => void } = {}): Promise<Run> {
  const node = [process.execPath, "--input-type=module", "-e", CHILD];
  const [command, ...args] = opts.fileLimitBlocks === undefined ? node : ["/bin/sh", "-c", `trap "" XFSZ; ulimit -f ${opts.fileLimitBlocks}; exec "$0" "$@"`, ...node];
  const t0 = Date.now();
  const child = spawn(command!, args, { env: { ...env, CHILD_CONFIG: JSON.stringify({ grants, ...config }) }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child); opts.onSpawn?.(child);
  const run: Run = { code: null, lines: [], stderr: "", exitAt: 0 };
  child.stderr!.on("data", (chunk) => { run.stderr += String(chunk); });
  createInterface({ input: child.stdout! }).on("line", (text) => {
    const line = JSON.parse(text) as Line;
    if (line.kind === "result" || line.kind === "error") run.resultAt = Date.now() - t0;
    run.lines.push(line); opts.onLine?.(line);
  });
  const killer = setTimeout(() => child.kill("SIGKILL"), 75_000);
  return new Promise((resolve) => child.on("exit", (code) => {
    clearTimeout(killer); run.code = code; run.exitAt = Date.now() - t0;
    setImmediate(() => resolve(run));
  }));
}
const tool = (run: Run, id: string) => String(run.lines.find((line) => line.kind === "tool" && line.id === id)?.content ?? "");
const result = (run: Run) => run.lines.find((line) => line.kind === "result") as (Line & { status: string; error?: string; session?: { execution: string; uncommittedTools: string[] } }) | undefined;
const recallIds = (run: Run) => run.lines.filter((line) => line.kind === "memory" && line.action === "recall").flatMap((line) => line.ids as string[]);
const disk = (root: string) => { const file = memoryScopePaths(root, "proj").records; return existsSync(file) ? readFileSync(file, "utf8") : ""; };
const diskIds = (root: string) => (JSON.parse(disk(root) || '{"records":[]}') as { records: Array<{ id: string }> }).records.map((record) => record.id);
const execution = (root: string, sessionId: string) => (JSON.parse(readFileSync(sessionPaths(root, sessionId).state, "utf8")) as { execution: { state: string; reason?: string; uncommittedTools?: string[] } }).execution;
/** A live peer holding the store lock: a fresh mtime every second, so it is never taken over as stale. */
function holdStoreLock(root: string): () => void {
  const lock = `${memoryScopePaths(root, "proj").records}.lock`;
  writeFileSync(lock, "held by a live peer");
  const beat = setInterval(() => { const now = new Date(); try { utimesSync(lock, now, now); } catch { /* released */ } }, 1_000);
  let held = true;
  const release = () => { if (held) { held = false; clearInterval(beat); rmSync(lock, { force: true }); } };
  releases.push(release);
  return release;
}
const remember = (id: string, content: string) => ({ calls: [[id, "memory_remember", { content }]] });
const recall = (id: string, query: string, extra: Record<string, unknown> = {}) => ({ calls: [[id, "memory_recall", { query, limit: 1 }]], ...extra });
async function seed(env: NodeJS.ProcessEnv, root: string, big: boolean): Promise<void> {
  const notes = big ? Array.from({ length: 10 }, (_, i) => [`s${i}`, "memory_remember", { content: `SEED-${i} ${"a".repeat(1990)}` }]) : [["s0", "memory_remember", { content: "SEED-0 kept" }]];
  const run = await launch(env, { root, sessionId: "S", plan: [{ calls: notes }, { say: "seeded" }] });
  expect(result(run)?.status, run.stderr).toBe("completed");
  if (big) expect(Buffer.byteLength(disk(root))).toBeGreaterThan(32 * 1024);
}
/** I2 for one run: not completed, the error names the call, the session is interrupted naming it. */
function expectUncommitted(run: Run, root: string, sessionId: string, callId: string, status = "failed"): void {
  const r = result(run);
  expect(r?.status, JSON.stringify(r)).toBe(status);
  if (status === "failed") expect(r?.error).toMatch(new RegExp(`memory_remember:${callId}`));
  expect(r?.session?.execution).toBe("interrupted");
  expect(r?.session?.uncommittedTools).toContain(`memory_remember:${callId}`);
  expect(execution(root, sessionId)).toMatchObject({ state: "interrupted", reason: "uncommitted-write" });
  expect(execution(root, sessionId).uncommittedTools).toContain(`memory_remember:${callId}`);
}
/** I1 for one run: no recall returned the note, and every recalled id is on disk. */
function expectNoPhantom(run: Run, root: string, recallId: string, note: string): void {
  expect(tool(run, recallId)).not.toContain(note);
  for (const id of recallIds(run)) expect(diskIds(root)).toContain(id);
}
/** Restart: the session is refused as interrupted before any model call; another session recalls disk truth. */
async function expectRestartTruth(env: NodeJS.ProcessEnv, root: string, sessionId: string, note: string): Promise<void> {
  const again = await launch(env, { root, sessionId, plan: [{ say: "never" }] });
  expect(again.lines.find((line) => line.kind === "error")).toMatchObject({ code: "interrupted", calls: 0 });
  const reader = await launch(env, { root, sessionId: "R", plan: [recall("q9", note), { say: "ok" }] });
  expect(result(reader)?.status, reader.stderr).toBe("completed");
  expect(tool(reader, "q9")).not.toContain(note);
  expect(disk(root)).not.toContain(note);
  for (const id of recallIds(reader)) expect(diskIds(root)).toContain(id);
}

describe("Omega Agents memory write fault matrix (Phase 2b redesign)", () => {
  it.skipIf(process.platform === "win32")("put throws (a real EFBIG): never reported stored, recall reads disk, the run is not completed and the session is interrupted", async () => {
    const env = await isolatedEnv(), root = await temp("omega-fault-efbig-");
    await seed(env, root, true);
    const before = disk(root);
    const NOTE = "EFBIG-NOTE-7373";
    const run = await launch(env, { root, sessionId: "A", plan: [remember("w", `${NOTE} the release freeze starts Monday`), recall("q", `${NOTE} release freeze`), { say: "Stored and verified." }] }, { fileLimitBlocks: 24 });
    expect(tool(run, "w")).toMatch(/did not complete \(EFBIG\); it may or may not have been stored, so recall before retrying/);
    expect(tool(run, "w")).not.toMatch(/\.omega|memory\.json/);
    expectNoPhantom(run, root, "q", NOTE);
    expectUncommitted(run, root, "A", "w");
    expect(disk(root)).toBe(before);
    await expectRestartTruth(env, root, "A", NOTE);
  }, 90_000);

  for (const timeoutMs of [undefined, 5_000]) {
    it(`put pending at the ${timeoutMs ?? "default (10000 ms)"} tool timeout: no phantom recall, the wait stops, nothing lands later`, async () => {
      const env = await isolatedEnv(), root = await temp("omega-fault-timeout-");
      await seed(env, root, false);
      const release = holdStoreLock(root);
      const NOTE = "TIMEOUT-NOTE-6161";
      const run = await launch(env, { root, sessionId: "A", options: timeoutMs === undefined ? {} : { toolTimeoutMs: timeoutMs },
        plan: [remember("w", `${NOTE} the on-call rotation moves to Wednesday`), recall("q", `${NOTE} on-call rotation`), { say: "Stored and verified." }] });
      expect(tool(run, "w")).toMatch(new RegExp(`timed out after ${timeoutMs ?? 10_000} ?ms`));
      expectNoPhantom(run, root, "q", NOTE);
      expectUncommitted(run, root, "A", "w");
      expect(run.exitAt - run.resultAt!).toBeLessThan(3_000);
      release();
      expect(disk(root)).not.toContain(NOTE);
      await expectRestartTruth(env, root, "A", NOTE);
    }, 90_000);
  }

  it.skipIf(process.platform === "win32")("a SIGKILLed writer's lock residue, then a real write failure: the timed-out wait stops, the stale break meets EFBIG, neither is stored", async () => {
    const env = await isolatedEnv(), root = await temp("omega-fault-crash-");
    await seed(env, root, true);
    const records = memoryScopePaths(root, "proj").records, before = disk(root);
    const holder = spawn(process.execPath, ["--input-type=module", "-e", HOLDER, records], { env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(holder);
    await new Promise<void>((resolve) => createInterface({ input: holder.stdout! }).on("line", (line) => { if (line === "holding") resolve(); }));
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.on("exit", resolve));
    expect(readFileSync(`${records}.lock`, "utf8")).toMatch(/^omega-memory-lock\/v1 pid=\d+/);
    // Launching a real CLI can take longer than the stale window on a loaded machine; keep the residue's mtime fresh
    // (content untouched, no live owner) until launch A has run, then let it age from the last touch.
    const lockFile = `${records}.lock`;
    const touch = () => { const now = new Date(); try { utimesSync(lockFile, now, now); } catch { /* removed */ } };
    touch();
    const keepFresh = setInterval(touch, 1_000);
    const NOTE = "CRASH-NOTE-3131";
    const a = await launch(env, { root, sessionId: "A", options: { toolTimeoutMs: 5_000 }, plan: [remember("w", `${NOTE} rotate the signing key`), recall("q", `${NOTE} signing key`), { say: "Stored and verified." }] }, { fileLimitBlocks: 24 })
      .finally(() => clearInterval(keepFresh));
    const killedAt = Date.now();
    expect(tool(a, "w")).toMatch(/timed out after 5000 ?ms/);
    expectNoPhantom(a, root, "q", NOTE);
    expectUncommitted(a, root, "A", "w");
    expect(a.exitAt - a.resultAt!).toBeLessThan(3_000);
    // Once the residue is stale, the next write breaks it and meets the real write failure.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 11_000 - (Date.now() - killedAt))));
    const NOTE2 = "CRASH-NOTE-4242";
    const b = await launch(env, { root, sessionId: "B", plan: [remember("w2", `${NOTE2} rotate the backup key`), recall("q2", `${NOTE2} backup key`), { say: "Stored and verified." }] }, { fileLimitBlocks: 24 });
    expect(tool(b, "w2")).toMatch(/did not complete \(EFBIG\)/);
    expectNoPhantom(b, root, "q2", NOTE2);
    expectUncommitted(b, root, "B", "w2");
    expect(existsSync(`${records}.lock`)).toBe(false);
    expect(disk(root)).toBe(before);
    await expectRestartTruth(env, root, "A", NOTE);
    await expectRestartTruth(env, root, "B", NOTE2);
  }, 120_000);

  for (const stop of ["cancel", "deadline"] as const) {
    it(`${stop} during the store lock wait: settles at once, the process exits, and the write never lands after the lock frees`, async () => {
      const env = await isolatedEnv(), root = await temp(`omega-fault-${stop}-`);
      await seed(env, root, false);
      const release = holdStoreLock(root);
      const NOTE = `${stop.toUpperCase()}-NOTE-5151`;
      // The lock frees right after the result: a wait that outlived its run would now take it and write.
      const writeLock = memoryScopePaths(root, "proj").writeLock;
      // Cancel once the write holds the scope's write.lock and has gone on to wait for the store lock.
      const cancelWhenWaiting = (child: ChildProcess) => {
        const poll = setInterval(() => { if (existsSync(writeLock)) { clearInterval(poll); setTimeout(() => child.kill("SIGUSR2"), 300); } }, 20);
        child.on("exit", () => clearInterval(poll));
      };
      const run = await launch(env, { root, sessionId: "A", plan: [remember("w", `${NOTE} the vault moved`), { say: "never" }], ...(stop === "deadline" ? { options: { maxDurationMs: 3_000 } } : {}) },
        { onLine: (line) => { if (line.kind === "result") release(); }, ...(stop === "cancel" ? { onSpawn: cancelWhenWaiting } : {}) });
      const r = result(run)!;
      if (stop === "cancel") { expect(r.status).toBe("canceled"); expect(r.settleAfterAbortMs as number).toBeLessThan(1_000); }
      else {
        expect(r.status).toBe("timed_out");
        expect((r.budget as { uncertainWrites: string[] }).uncertainWrites).toContain("memory_remember:w");
      }
      expectUncommitted(run, root, "A", "w", r.status);
      expect(run.exitAt - run.resultAt!).toBeLessThan(2_000);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(disk(root)).not.toContain(NOTE);
      await expectRestartTruth(env, root, "A", NOTE);
    }, 90_000);
  }

  it("late completion after the model was told 'timed out': the stopped wait cannot write once the lock frees, and the run is not completed", async () => {
    const env = await isolatedEnv(), root = await temp("omega-fault-late-");
    await seed(env, root, false);
    const release = holdStoreLock(root);
    const NOTE = "LATE-NOTE-9191";
    // The lock frees as soon as the model has been told "timed out"; the model waits 2.5 s, then recalls.
    const run = await launch(env, { root, sessionId: "A", options: { toolTimeoutMs: 2_000 },
      plan: [remember("w", `${NOTE} the freeze moved to Friday`), recall("q", `${NOTE} freeze moved`, { waitMs: 2_500 }), { say: "Stored and verified." }] },
    { onLine: (line) => { if (line.kind === "tool" && line.id === "w") release(); } });
    expect(tool(run, "w")).toMatch(/timed out after 2000 ?ms/);
    expect(disk(root)).not.toContain(NOTE);
    expectNoPhantom(run, root, "q", NOTE);
    expect(run.lines.filter((line) => line.kind === "memory" && line.action === "write")).toEqual([]);
    expectUncommitted(run, root, "A", "w");
    await expectRestartTruth(env, root, "A", NOTE);
  }, 90_000);
});
