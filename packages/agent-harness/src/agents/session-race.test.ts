import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sessionPaths } from "./session-store.js";

// Cancellation swept across the whole open/dispatch/commit window of a named session, each run in a
// REAL separate Node process against the BUILT packages, with a deterministic scripted model only.
// A cancel at any offset must leave the session idle and continuable, never an orphaned `running`
// marker (which the next open would refuse as interrupted).
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const agents = pathToFileURL(path.join(repo, "packages/agent-harness/dist/agents/index.js")).href;
const testing = pathToFileURL(path.join(repo, "packages/core/dist/testing.js")).href;
const CHILD = `
import { createOmegaAgent } from ${JSON.stringify(agents)};
import { scriptedModel } from ${JSON.stringify(testing)};
const { root, mode, offset, options, at } = JSON.parse(process.env.CHILD_CONFIG);
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const turns = mode === "continue" ? ["continued"] : [() => {
  if (at === "dispatch") { setImmediate(cancel); return new Promise(() => {}); }
  return { toolCalls: [{ id: "t1", name: "omega_todo", arguments: { action: "add", title: "race todo" } }] };
}, () => {
  // The next model request cannot start until the tool turn has committed.
  if (at === "turn") setImmediate(cancel);
  return new Promise(() => {});
}];
const provider = scriptedModel({ id: "race-model", turns, limits: { inputTokens: { value: 1_000_000, source: "catalog" } } });
const handle = await createOmegaAgent({ provider, workspaceRoot: root, ...options, ...(mode === "deadline" ? { maxDurationMs: offset } : {}) });
const stop = new AbortController();
const cancel = () => { if (mode === "abort") stop.abort(new Error("sweep abort")); else if (mode === "close") void handle.close(); };
const running = handle.run({ task: mode === "continue" ? "continue" : "race", sessionId: "race", signal: stop.signal });
if (at === "open") cancel();
else if (at === undefined && (mode === "abort" || mode === "close")) setTimeout(cancel, offset);
try {
  const result = await running;
  out({ kind: "result", status: result.status, providerCalls: provider.calls, session: result.session ?? null, error: result.error ?? null });
} catch (error) {
  out({ kind: "error", code: error.code, message: error.message, providerCalls: provider.calls }); process.exitCode = 3;
} finally { await handle.close(); }
`;

type Outcome = { kind: string; status?: string; providerCalls?: number; session?: { restoredMessages: number } | null; code?: string; message?: string };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function workspace(): Promise<string> { const dir = await mkdtemp(path.join(tmpdir(), "omega-session-race-")); dirs.push(dir); return realpath(dir); }
async function isolatedEnv(): Promise<NodeJS.ProcessEnv> {
  const home = await workspace(); await mkdir(path.join(home, "tmp"));
  return { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), TMPDIR: path.join(home, "tmp") };
}
function child(env: NodeJS.ProcessEnv, config: Record<string, unknown>): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--input-type=module", "-e", CHILD], { env: { ...env, CHILD_CONFIG: JSON.stringify(config) }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    proc.stdout.on("data", (chunk) => { stdout += String(chunk); });
    proc.stderr.on("data", (chunk) => { stderr += String(chunk); });
    proc.on("error", reject);
    proc.on("exit", () => {
      const last = stdout.trim().split("\n").filter(Boolean).at(-1);
      if (!last) reject(new Error(`child printed nothing: ${stderr.slice(-800)}`)); else resolve(JSON.parse(last) as Outcome);
    });
  });
}
const state = (root: string) => JSON.parse(readFileSync(sessionPaths(root, "race").state, "utf8"));

/** Seed a session, pad its history to the requested size, and return the pristine bytes to restore per run. */
async function seeded(env: NodeJS.ProcessEnv, pads: number, padChars: number, options: Record<string, unknown>) {
  const root = await workspace();
  const seed = await child(env, { root, mode: "continue", offset: 0, options });
  expect(seed).toMatchObject({ kind: "result", status: "completed" });
  const s = state(root);
  for (let i = 0; i < pads; i++) s.history.push({ role: "user", content: `pad ${i} ${"p".repeat(padChars)}` }, { role: "assistant", content: `ok ${i}` });
  return { root, pristine: JSON.stringify(s), messages: s.history.length as number };
}

async function sweep(env: NodeJS.ProcessEnv, seed: Awaited<ReturnType<typeof seeded>>, offsets: number[], options: Record<string, unknown>) {
  const paths = sessionPaths(seed.root, "race");
  const modes = ["deadline", "abort", "close"] as const;
  const outcomes: Array<Record<string, unknown>> = [];
  // Retain every timed sample, but bracket it with causal checkpoints. On a slow filesystem all
  // 2..62 ms samples can precede dispatch of the 26 MB history; elapsed time is not a lifecycle gate.
  const cases = [
    ...offsets.map((offset, index) => ({ mode: modes[index % modes.length]!, offset, at: undefined })),
    ...(["open", "dispatch", "turn"] as const).flatMap((at) => (["abort", "close"] as const).map((mode) => ({ mode, offset: 0, at })))
  ];
  for (const { mode, offset, at } of cases) {
    writeFileSync(paths.state, seed.pristine, { mode: 0o600 });
    const outcome = await child(env, { root: seed.root, mode, offset, options, at });
    const s = state(seed.root);
    const record = { mode, offset, at, kind: outcome.kind, code: outcome.code, status: outcome.status, providerCalls: outcome.providerCalls,
      stored: s.execution.state, messages: s.history.length, claim: existsSync(paths.claim), lock: existsSync(paths.lock) };
    outcomes.push(record);
    // Never refused (no stale marker from an earlier iteration), always settled as a cancellation.
    expect(record).toMatchObject({ kind: "result", status: mode === "deadline" ? "timed_out" : "canceled", stored: "idle", claim: false, lock: false });
    // Nothing but whole committed turns: the prior boundary, or the one tool turn (user, assistant, tool).
    expect([seed.messages, seed.messages + 3]).toContain(record.messages);
    if (outcome.providerCalls === 0) expect(record.messages).toBe(seed.messages);
    if (at === "open") expect(outcome).toMatchObject({ providerCalls: 0, session: null });
    if (at === "dispatch" || at === "turn") {
      expect(outcome).toMatchObject({ providerCalls: at === "dispatch" ? 1 : 2, session: { durable: true, execution: "idle" } });
      expect(record.messages).toBe(seed.messages + (at === "turn" ? 3 : 0));
    }
  }
  // Samples plus checkpoints span the open and a committed tool turn regardless of disk speed.
  expect(outcomes.some((o) => o.providerCalls === 0)).toBe(true);
  expect(outcomes.some((o) => (o.providerCalls as number) >= 1)).toBe(true);
  const next = await child(env, { root: seed.root, mode: "continue", offset: 0, options });
  expect(next).toMatchObject({ kind: "result", status: "completed", providerCalls: 1 });
  expect(next.session?.restoredMessages).toBe(state(seed.root).history.length - 2);
  return outcomes;
}
const range = (from: number, to: number, step: number) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

describe("Omega Agents named sessions: cancellation swept across real processes", () => {
  it("a deadline, abort or close at any offset (large ~26 MB state) leaves the session idle and continuable", async () => {
    const env = await isolatedEnv();
    // This storage stress case must open the original 26 MB, not try to summarize it before dispatch.
    const options = { maxSessionBytes: 64_000_000, context: { compaction: false } };
    const seed = await seeded(env, 14, 1_900_000, options);
    expect(Buffer.byteLength(seed.pristine)).toBeGreaterThan(26_000_000);
    await sweep(env, seed, range(2, 62, 2), options);
  }, 480_000);

  it("a deadline, abort or close at small offsets near the DEFAULT byte cap leaves the session idle and continuable", async () => {
    const env = await isolatedEnv();
    // One recent document fits the scripted model's window while exercising the default storage cap
    // and default compaction policy. The scripted dispatches remain primary calls, not summary calls.
    const seed = await seeded(env, 1, 1_900_000, {});
    expect(Buffer.byteLength(seed.pristine)).toBeGreaterThan(1_900_000);
    expect(Buffer.byteLength(seed.pristine)).toBeLessThan(2_000_000);
    await sweep(env, seed, [...range(1, 12, 1), 40, 80, 160], {});
    expect(statSync(sessionPaths(seed.root, "race").state).size).toBeLessThan(2_000_000);
  }, 360_000);
});
