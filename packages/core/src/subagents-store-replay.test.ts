// Real files, real child processes: the file store's lock, repair and batch paths, the supervisor's sweep and
// cancel, the session tools, and the replay comparison's every change kind. Each test fails when the thing breaks.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  InMemorySubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  compareSubagentSessionReplays,
  createShellSubagentProfile,
  createSubagentResultTool,
  createSubagentSessionReplay,
  createSubagentSessionTools,
  inferRuntime,
  subagentSessionRecordToJson,
  subagentSessionReplayComparisonToJson,
  subagentSessionReplayToJson,
  type JsonObject,
  type SubagentSessionRecord,
  type ToolExecutionContext
} from "./index.js";
import { readStoreJson, writeStoreFile } from "../../../scripts/lib/store-text.mjs";

const dirs: string[] = [];
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-store-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const ctx = (sandbox: LocalSandbox): ToolExecutionContext => ({
  runId: "run_x", traceId: "trace_x", agent: { id: "lead" }, sessionId: "s", sandbox,
  remember: async () => { throw new Error("n/a"); }, learn: async () => undefined
} as unknown as ToolExecutionContext);

function record(overrides: Partial<SubagentSessionRecord> & { id: string }): SubagentSessionRecord {
  return {
    task: "t", profileId: "p", profileName: "P", runtime: "shell", status: "queued",
    createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
    budget: { maxDurationMs: 1000 }, ...overrides
  } as SubagentSessionRecord;
}

describe("inferRuntime", () => {
  it("maps known command names (any path) to a runtime and everything else to shell", () => {
    expect(inferRuntime("/usr/bin/code-agent")).toBe("code-agent");
    expect(inferRuntime("agent-cli")).toBe("code-agent");
    expect(inferRuntime("Review-Agent")).toBe("review-agent");
    expect(inferRuntime("review-cli")).toBe("review-agent");
    expect(inferRuntime("local-gateway")).toBe("local-gateway");
    expect(inferRuntime("gateway-cli")).toBe("local-gateway");
    expect(inferRuntime("local-operator")).toBe("local-operator");
    expect(inferRuntime("C:\\bin\\operator-cli")).toBe("local-operator");
    expect(inferRuntime("omega")).toBe("omega");
    expect(inferRuntime("ls")).toBe("shell");
  });
});

describe("FileSubagentSessionStore", () => {
  it("round-trips, sorts by creation, batch-updates only what the updater returns, and merges across instances", async () => {
    const file = path.join(await tmp(), "nested", "sessions.json");
    const a = new FileSubagentSessionStore(file);
    const b = new FileSubagentSessionStore(file);
    await a.save(record({ id: "late", createdAt: "2026-10-02T00:00:00.000Z" }));
    await b.save(record({ id: "early" }));
    expect((await a.list()).map((r) => r.id)).toEqual(["early", "late"]);
    const updated = await a.updateMany((r) => (r.id === "early" ? { ...r, status: "failed" as const } : undefined));
    expect(updated.map((r) => r.id)).toEqual(["early"]);
    expect((await b.get("early"))?.status).toBe("failed");
    expect((await b.get("late"))?.status).toBe("queued");
    expect(await a.updateMany(() => undefined)).toEqual([]);
    expect(await a.get("missing")).toBeUndefined();
    expect(await a.update("missing", (r) => r)).toBeUndefined();
  });

  it("clears a lock whose owner process is dead, then proceeds", async () => {
    const file = path.join(await tmp(), "sessions.json");
    const store = new FileSubagentSessionStore(file);
    await store.save(record({ id: "a" }));
    const dead = spawn(process.execPath, ["-e", "0"]);
    await new Promise((r) => dead.on("exit", r));
    const lock = `${file}.lock`;
    expect(existsSync(lock)).toBe(false);
    await mkdir(lock, { recursive: true });
    await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: dead.pid }), "utf8");
    expect((await store.get("a"))?.id).toBe("a");
    expect(existsSync(lock)).toBe(false);
  }, 20_000);

  it("waits for a live holder of the lock and then runs (two processes cannot interleave)", async () => {
    const file = path.join(await tmp(), "sessions.json");
    const store = new FileSubagentSessionStore(file);
    await store.save(record({ id: "a" }));
    const lock = `${file}.lock`;
    await mkdir(lock, { recursive: true });
    await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid }), "utf8");
    let finished = false;
    const pending = store.get("a").then((r) => { finished = true; return r; });
    await new Promise((r) => setTimeout(r, 300));
    expect(finished).toBe(false); // blocked by the live owner
    await rm(lock, { recursive: true, force: true });
    expect((await pending)?.id).toBe("a");
  }, 20_000);

  it("quarantines malformed records into a side file and keeps the valid ones", async () => {
    const dir = await tmp();
    const file = path.join(dir, "sessions.json");
    const store = new FileSubagentSessionStore(file);
    await store.save(record({ id: "good" }));
    const raw = await readStoreJson(file) as { sessions?: unknown[] } | unknown[];
    const sessions = Array.isArray(raw) ? raw : raw.sessions!;
    sessions.push({ id: "bad", nonsense: true });
    await writeStoreFile(file, JSON.stringify(Array.isArray(raw) ? sessions : { ...raw, sessions }));
    await expect(store.list()).rejects.toThrow(/Invalid subagent session record at index 1/);
    const quarantinePath = path.join(dir, "bad.json");
    const repaired = await store.quarantineMalformedRecords(quarantinePath);
    expect(repaired.validRecords.map((r) => r.id)).toEqual(["good"]);
    expect(repaired.malformedRecords).toHaveLength(1);
    expect(repaired.quarantinePath).toBe(quarantinePath);
    expect((await readStoreJson(quarantinePath)).malformedRecords).toHaveLength(1);
    expect((await store.list()).map((r) => r.id)).toEqual(["good"]);
    const clean = await store.quarantineMalformedRecords(path.join(dir, "none.json"));
    expect(clean.quarantinePath).toBeUndefined();
    expect(existsSync(path.join(dir, "none.json"))).toBe(false);
  });

  it("refuses a file that is not a session store", async () => {
    const file = path.join(await tmp(), "sessions.json");
    await writeFile(file, JSON.stringify({ unrelated: true }), "utf8");
    await expect(new FileSubagentSessionStore(file).list()).rejects.toThrow(/Invalid subagent session store file/);
  });
});

describe("SubagentSupervisor sweep, cancel and wait", () => {
  it("sweeps a stale record of a vanished supervisor to failed and leaves terminal and live ones alone", async () => {
    const store = new InMemorySubagentSessionStore();
    await store.save(record({ id: "stale", status: "running" }));
    await store.save(record({ id: "done", status: "succeeded" }));
    const supervisor = new SubagentSupervisor({ store });
    const swept = await supervisor.sweepStaleSessions("restarted");
    expect(swept.map((r) => [r.id, r.status, r.error])).toEqual([["stale", "failed", "restarted"]]);
    expect((await supervisor.get("done"))?.status).toBe("succeeded");
    expect(await supervisor.sweepStaleSessions()).toEqual([]);
    supervisor.dispose();
  });

  it("does not sweep a record that belongs to another live supervisor, and sweeps a dead process's", async () => {
    const store = new InMemorySubagentSessionStore();
    await store.save(record({ id: "other", status: "running", supervisorId: "someone-else", supervisorProcessId: process.pid }));
    const dead = spawn(process.execPath, ["-e", "0"]);
    await new Promise((r) => dead.on("exit", r));
    await store.save(record({ id: "mine-dead", status: "running", supervisorId: "me", supervisorProcessId: dead.pid! }));
    const supervisor = new SubagentSupervisor({ store, supervisorId: "me" });
    const swept = await supervisor.sweepStaleSessions();
    expect(swept.map((r) => r.id)).toEqual(["mine-dead"]);
    expect((await store.get("other"))?.status).toBe("running");
    supervisor.dispose();
    expect(() => new SubagentSupervisor({ supervisorId: "dup-1" }) && new SubagentSupervisor({ supervisorId: "dup-1" })).toThrow(/already active/);
  });

  it("a store without updateMany is swept record by record", async () => {
    const inner = new InMemorySubagentSessionStore();
    const noBatch = { save: inner.save.bind(inner), update: inner.update.bind(inner), get: inner.get.bind(inner), list: inner.list.bind(inner) };
    await inner.save(record({ id: "s1", status: "queued" }));
    const supervisor = new SubagentSupervisor({ store: noBatch });
    expect((await supervisor.sweepStaleSessions()).map((r) => r.id)).toEqual(["s1"]);
    supervisor.dispose();
  });

  it("wait and cancel on an unknown id throw; cancelling a finished session changes nothing; a runner that throws fails the session", async () => {
    const dir = await tmp();
    const supervisor = new SubagentSupervisor({
      runner: { defaultTimeoutMs: 1000, run: async () => { throw new Error("runner exploded"); } } as unknown as CommandSubagentRunner
    });
    await expect(supervisor.wait("nope")).rejects.toThrow(/Unknown subagent session/);
    await expect(supervisor.cancel("nope")).rejects.toThrow(/Unknown subagent session/);
    const started = await supervisor.start({ task: "t", profile: createShellSubagentProfile({ command: process.execPath, args: ["-e", "0"] }), sandbox: new LocalSandbox(dir) });
    const finished = await supervisor.wait(started.id);
    expect(finished.status).toBe("failed");
    expect(finished.error).toBe("runner exploded");
    expect((await supervisor.cancel(started.id)).status).toBe("failed");
    supervisor.dispose();
  });
});

describe("subagent session tools and result tool", () => {
  it("start, status, replay and cancel work through the tool surface on a real child", async () => {
    const dir = await tmp();
    const supervisor = new SubagentSupervisor();
    const profile = createShellSubagentProfile({ id: "quick", command: process.execPath, args: ["-e", "process.stdin.on('data',d=>process.stdout.write('got:'+d))"] });
    const [start, status, replay, cancel] = createSubagentSessionTools({ supervisor, profiles: [profile], approval: { mode: "never" } });
    const c = ctx(new LocalSandbox(dir));
    const started = (await start!.execute({ profileId: "quick", task: "hi" }, c)) as JsonObject;
    const id = String(started.id);
    await supervisor.wait(id);
    const read = (await status!.execute({ sessionId: id }, c)) as JsonObject;
    expect(read.status).toBe("succeeded");
    const timeline = (await replay!.execute({ sessionId: id, previewChars: 3 }, c)) as JsonObject;
    expect((timeline.transcript as JsonObject).stdoutPreview).toMatch(/^got/);
    expect((timeline.transcript as JsonObject).truncated).toBe(true); // 3 preview chars of "got:hi"
    expect(((await cancel!.execute({ sessionId: id, reason: "late" }, c)) as JsonObject).status).toBe("succeeded");
    await expect(status!.execute({ sessionId: "nope" }, c)).rejects.toThrow(/Unknown subagent session/);
    await expect(replay!.execute({ sessionId: "nope" }, c)).rejects.toThrow(/Unknown subagent session/);
    supervisor.dispose();
  });

  it("subagent_result compacts a run and defaults what is missing", async () => {
    const tool = createSubagentResultTool();
    const c = ctx(new LocalSandbox(await tmp()));
    const full = (await tool.execute({ run: { id: "r", profileId: "p", runtime: "shell", status: "failed", exitCode: 2, timedOut: true, cancelled: false, summary: "boom", evidence: { taskPreview: "t", stdoutPreview: "o", stderrPreview: "e", stdoutBytes: 1, stderrBytes: 2, extra: "dropped" } } }, c)) as JsonObject;
    expect(full).toMatchObject({ id: "r", status: "failed", exitCode: 2, timedOut: true, summary: "boom", evidence: { stdoutBytes: 1, stderrBytes: 2 } });
    expect(JSON.stringify(full)).not.toContain("dropped");
    const empty = (await tool.execute({ run: "not an object" as never }, c)) as JsonObject;
    expect(empty).toMatchObject({ id: "", status: "unknown", exitCode: 0, timedOut: false, summary: "", evidence: { stdoutBytes: 0 } });
  });
});

describe("session replay and comparison", () => {
  const result = (overrides: Record<string, unknown> = {}) => ({
    id: "r", profileId: "p", runtime: "shell", status: "succeeded", exitCode: 0, timedOut: false, cancelled: false,
    summary: "ok", stdout: "out", stderr: "", startedAt: "2026-10-01T00:00:01.000Z", endedAt: "2026-10-01T00:00:02.000Z",
    durationMs: 100, timeoutMs: 1000, evidence: { taskPreview: "t", stdoutPreview: "out", stderrPreview: "", stdoutBytes: 3, stderrBytes: 0 }, ...overrides
  });
  const base = (id: string, extra: Partial<SubagentSessionRecord> = {}) => record({
    id, status: "succeeded", startedAt: "2026-10-01T00:00:01.000Z", endedAt: "2026-10-01T00:00:02.000Z",
    parent: { traceId: "t", runId: "r" }, result: result() as never, ...extra
  });

  it("builds findings for each unhealthy status and a timeline in time order", () => {
    const failed = createSubagentSessionReplay(base("f", { status: "failed", error: "bad", result: undefined, parent: undefined }));
    expect(failed.findings.map((f) => f.code)).toEqual(expect.arrayContaining(["missing_parent_lineage", "missing_terminal_result", "subagent_failed"]));
    expect(failed.timeline.map((e) => e.kind)).toContain("failed");
    const timedOut = createSubagentSessionReplay(base("t", { status: "timed_out", result: result({ status: "timed_out", durationMs: 1500 }) as never }));
    expect(timedOut.findings.map((f) => f.code)).toEqual(expect.arrayContaining(["budget_exhausted"]));
    expect(timedOut.budget.overrunMs).toBe(500);
    const cancelled = createSubagentSessionReplay(base("c", { status: "cancelled", cancelRequestedAt: "2026-10-01T00:00:01.500Z", cancelReason: "operator" }));
    expect(cancelled.findings.map((f) => f.code)).toContain("operator_intervention");
    expect(cancelled.timeline.map((e) => e.kind)).toContain("cancel_requested");
    const truncated = createSubagentSessionReplay(base("p", { result: result({ stdout: "x".repeat(100) }) as never }), { previewChars: 10 });
    expect(truncated.transcript.truncated).toBe(true);
    expect(truncated.transcript.stdoutPreview.length).toBeLessThanOrEqual(15);
    expect(subagentSessionReplayToJson(truncated)).toMatchObject({ protocol: "omega-subagent-session-replay/v0" });
  });

  it("compares two sessions and reports each kind of change with its severity", () => {
    const good = createSubagentSessionReplay(base("good"));
    const worse = createSubagentSessionReplay(base("worse", {
      status: "failed",
      parent: undefined,
      memoryScope: { namespace: "n" },
      budget: { maxDurationMs: 5000 },
      result: result({ status: "failed", exitCode: 1, durationMs: 4000, stdout: "x".repeat(200_000), evidence: { taskPreview: "t", stdoutPreview: "", stderrPreview: "", stdoutBytes: 200_000, stderrBytes: 0 } }) as never,
      profileId: "other"
    }));
    const cmp = compareSubagentSessionReplays(good, worse, { requireSameProfile: true });
    const codes = cmp.changes.map((c) => c.code);
    expect(codes).toEqual(expect.arrayContaining(["status_changed", "profile_changed", "parent_lineage_lost", "memory_scope_changed", "budget_widened"]));
    expect(cmp.changes.find((c) => c.code === "profile_changed")!.severity).toBe("critical");
    expect(cmp.passed).toBe(false);
    expect(subagentSessionReplayComparisonToJson(cmp)).toMatchObject({ protocol: "omega-subagent-session-replay-comparison/v0" });
    const better = compareSubagentSessionReplays(worse, good);
    expect(better.changes.map((c) => c.code)).toEqual(expect.arrayContaining(["status_improved", "parent_lineage_improved", "budget_tightened"]));
    expect(better.passed).toBe(true);
    const lineage = compareSubagentSessionReplays(
      createSubagentSessionReplay(base("a")),
      createSubagentSessionReplay(base("b", { parent: { traceId: "other", runId: "r2" } }))
    );
    expect(lineage.changes.map((c) => c.code)).toContain("parent_lineage_changed");
  });
});

describe("record JSON", () => {
  it("round-trips through the tool JSON with memory scope, profile description and supervisor ids", () => {
    const rec = base2();
    const json = subagentSessionRecordToJson(rec);
    expect(json).toMatchObject({ id: "full", supervisorId: "sup", memoryScope: { namespace: "ns", tags: ["a"] }, profileDescription: "desc" });
  });
});
function base2(): SubagentSessionRecord {
  return record({ id: "full", supervisorId: "sup", supervisorProcessId: 7, memoryScope: { namespace: "ns", tags: ["a"] }, profileDescription: "desc", profileMetadata: { k: "v" } });
}
