import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, MemoryFileLockError, type JsonObject, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { createOmegaAgentMemoryGate, memoryScopePaths } from "./memory.js";
import { sessionPaths } from "./session-store.js";
import type { CreateOmegaAgentOptions, OmegaAgentEvent, OmegaAgentMemoryGate, OmegaAgentRunResult } from "./types.js";

// A memory write that fails after it started, one that cannot be confirmed, and recall errors (L5).
// Deterministic function models only; the write failure is real: the records file is replaced by a
// directory while the write waits for the store lock, so the write meets it inside the lock.
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function workspace(): Promise<string> { const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-memory-failure-"))); dirs.push(dir); return dir; }
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
const toolText = (request: ModelRequest, id: string) => String(request.messages.find((m) => m.role === "tool" && m.toolCallId === id)?.content ?? "");
type Turn = { id: string; name: "memory_recall" | "memory_remember"; args: JsonObject; before?: () => Promise<void> };

/** One memory call per turn; returns what each call gave the model and the run's memory events. */
async function turns(root: string, gate: OmegaAgentMemoryGate, sessionId: string, plan: readonly Turn[], options: Partial<CreateOmegaAgentOptions> = {}) {
  const seen = new Map<string, string>();
  const provider = functionModel({ respond: async (request, { call: n }) => {
    if (n > 1) seen.set(plan[n - 2]!.id, toolText(request, plan[n - 2]!.id));
    const turn = plan[n - 1];
    if (turn === undefined) return "Stored and verified.";
    await turn.before?.();
    return { toolCalls: [call(turn.id, turn.name, turn.args)] };
  } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, ...options, memory: { scope: "project", gate } });
  const events: OmegaAgentEvent[] = [];
  try { for await (const event of handle.stream({ task: "use memory", sessionId })) events.push(event); }
  finally { await handle.close(); }
  const result = (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result as OmegaAgentRunResult;
  return { result, seen, memoryEvents: events.filter((event): event is Extract<OmegaAgentEvent, { type: "memory" }> => event.type === "memory") };
}
const leaks = (text: string, root: string) => text.includes(root) || /\.omega|memory\.json|write\.lock/.test(text);
const stored = async (root: string, sessionId: string) => JSON.parse(await readFile(sessionPaths(root, sessionId).state, "utf8")) as { execution: { state: string; reason?: string; uncommittedTools?: string[] }; lastRun: { status: string } };

describe("Omega Agents memory after a failed write (Phase 2b)", () => {
  it("a write that fails after it started is never reported stored: recall reads disk, the run is failed and its session interrupted", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    const { records } = memoryScopePaths(root, "project");
    const seeded = await turns(root, gate, "alpha", [{ id: "s", name: "memory_remember", args: { content: "SEED-NOTE the deploy window is Friday" } }]);
    expect(seeded.seen.get("s")).toMatch(/"stored":true/);
    const original = await readFile(records, "utf8");
    // A live peer holds the store lock; while the write waits for it, the records file becomes a directory.
    // The write then takes the lock and its read of the document it must merge fails: the store refuses a non-file (MEM_STORE_FILE_REFUSED; EISDIR without that check).
    const holdThenBreak = async () => {
      await writeFile(`${records}.lock`, "held by a live peer");
      setTimeout(async () => {
        await rm(records); await mkdir(records); await writeFile(path.join(records, "occupied"), "x");
        await rm(`${records}.lock`);
      }, 300);
    };
    const restore = async () => { await rm(records, { recursive: true, force: true }); await writeFile(records, original); };
    const failed = await turns(root, gate, "alpha", [
      { id: "w", name: "memory_remember", args: { content: "PHANTOM-NOTE the release freeze starts Monday" }, before: holdThenBreak },
      { id: "q", name: "memory_recall", args: { query: "release freeze deploy window", limit: 5 }, before: restore },
      { id: "w2", name: "memory_remember", args: { content: "PHANTOM-NOTE the release freeze starts Monday" } }
    ]);
    const written = failed.seen.get("w")!, recalled = failed.seen.get("q")!, retried = failed.seen.get("w2")!;
    expect(written).toMatch(/the write did not complete \((?:EISDIR|MEM_STORE_FILE_REFUSED)\); it may or may not have been stored, so recall before retrying/);
    expect(leaks(written, root)).toBe(false);
    // Recall answers from disk: the stored seed is there, the unwritten note is not.
    expect(recalled).toContain("SEED-NOTE");
    expect(recalled).not.toContain("PHANTOM-NOTE");
    const disk = await readFile(records, "utf8");
    expect(disk).toBe(original);
    const recallIds = failed.memoryEvents.filter((event) => event.action === "recall").flatMap((event) => event.ids);
    expect(recallIds.length).toBeGreaterThan(0);
    for (const id of recallIds) expect(disk).toContain(id);
    expect(failed.memoryEvents.filter((event) => event.action === "write")).toEqual([]);
    expect(retried).toMatch(/An earlier memory write in this run did not complete; refusing further writes/);
    // The run is not completed, and the session names the uncommitted write.
    expect(failed.result.status).toBe("failed");
    expect(failed.result.error).toMatch(/memory_remember:w\b.*may or may not be stored/);
    expect(failed.result.session).toMatchObject({ execution: "interrupted", uncommittedTools: ["memory_remember:w"] });
    expect(await stored(root, "alpha")).toMatchObject({ execution: { state: "interrupted", reason: "uncommitted-write", uncommittedTools: ["memory_remember:w"] }, lastRun: { status: "failed" } });

    // The next run on that session is refused before any model call; another granted session reads disk truth.
    await expect(turns(root, gate, "alpha", [])).rejects.toMatchObject({ code: "interrupted" });
    gate.grant({ sessionId: "gamma", scope: "project", rights: ["read"] });
    const next = await turns(root, gate, "gamma", [{ id: "q", name: "memory_recall", args: { query: "release freeze deploy window", limit: 5 } }]);
    expect(next.result.status).toBe("completed");
    expect(next.seen.get("q")).toContain("SEED-NOTE");
    expect(next.seen.get("q")).not.toContain("PHANTOM-NOTE");
  });

  it("a write that reached disk but could not be confirmed is recalled from disk, and still leaves the run uncommitted", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    vi.spyOn(FileMemoryStore.prototype, "isDurable").mockResolvedValueOnce(false);
    const run = await turns(root, gate, "alpha", [
      { id: "w", name: "memory_remember", args: { content: "LANDED-NOTE the vault code is 7421" } },
      { id: "q", name: "memory_recall", args: { query: "vault code" } }
    ]);
    expect(run.seen.get("w")).toMatch(/did not complete \(NOT_DURABLE\); it may or may not have been stored/);
    expect(run.seen.get("q")).toContain("LANDED-NOTE");
    expect(await readFile(memoryScopePaths(root, "project").records, "utf8")).toContain("LANDED-NOTE");
    expect(run.result.status).toBe("failed");
    expect(run.result.session).toMatchObject({ execution: "interrupted", uncommittedTools: ["memory_remember:w"] });
  });

  it("a write that lands after core's tool timeout gave up on it: the model was told 'timed out', the write's memory event still arrives, and the run is not completed", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    // The note is renamed into place, then the read-back is slow: core's 300 ms tool timeout fires first.
    const original = FileMemoryStore.prototype.isDurable;
    vi.spyOn(FileMemoryStore.prototype, "isDurable").mockImplementationOnce(async function (this: FileMemoryStore, id: string) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      return original.call(this, id);
    });
    const events: OmegaAgentEvent[] = [];
    const seen = new Map<string, string>();
    const provider = functionModel({ respond: async (request, { call: n }) => {
      if (n === 1) return { toolCalls: [call("w", "memory_remember", { content: "LATE-NOTE the freeze moved" })] };
      seen.set("w", toolText(request, "w"));
      return "Stored and verified.";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, toolTimeoutMs: 300, memory: { scope: "project", gate } });
    try { for await (const event of handle.stream({ task: "remember", sessionId: "alpha" })) events.push(event); }
    finally { await handle.close(); }
    const result = (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result;
    expect(seen.get("w")).toMatch(/timed out after 300 ?ms/);
    const writes = events.filter((event): event is Extract<OmegaAgentEvent, { type: "memory" }> => event.type === "memory" && event.action === "write");
    expect(writes).toHaveLength(1);
    const disk = await readFile(memoryScopePaths(root, "project").records, "utf8");
    expect(disk).toContain("LATE-NOTE");
    expect(disk).toContain(writes[0]!.ids[0]!);
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/memory_remember:w\b/);
    expect(result.session).toMatchObject({ execution: "interrupted", uncommittedTools: ["memory_remember:w"] });
  });

  // After ANY unknown outcome, including a call core's tool timeout gave up on while it only waited for a lock
  // (nothing was written), every further remember in that run is refused before it writes; the run is not
  // completed and the session names only the timed-out call.
  for (const lock of ["store", "scope"] as const) {
    it(`after core's tool timeout gave up on a write waiting for the ${lock} lock, a later write in the same run is refused even once the lock is free`, async () => {
      const root = await workspace();
      const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
      const paths = memoryScopePaths(root, "project");
      await turns(root, gate, "alpha", [{ id: "s", name: "memory_remember", args: { content: "SEED-NOTE kept" } }]);
      const seeded = await readFile(paths.records, "utf8");
      // A live peer: a fresh store lock file, or a scope write.lock owned by another live process.
      const helper = lock === "scope" ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }) : undefined;
      if (lock === "store") { const now = new Date(); await writeFile(`${paths.records}.lock`, "held by a live peer"); await utimes(`${paths.records}.lock`, now, now); }
      else await writeFile(paths.writeLock, JSON.stringify({ pid: helper!.pid, token: "external-live-writer" }));
      const release = () => rm(lock === "store" ? `${paths.records}.lock` : paths.writeLock, { force: true });
      const approved: string[] = [];
      try {
        const run = await turns(root, gate, "alpha", [
          { id: "w1", name: "memory_remember", args: { content: "FIRST-NOTE timed out" } },
          // The peer frees the lock before the model asks again; the refusal must not depend on the lock.
          { id: "w2", name: "memory_remember", args: { content: "SECOND-NOTE after the timeout" }, before: release }
        ], { toolTimeoutMs: 300, approval: (request) => { approved.push(String(request.arguments.content)); return true; } });
        // Each write still asks for its own approval; the refusal comes after it.
        expect(approved).toEqual(["FIRST-NOTE timed out", "SECOND-NOTE after the timeout"]);
        expect(run.seen.get("w1")).toMatch(/timed out after 300 ?ms/);
        expect(run.seen.get("w2")).toMatch(/An earlier memory write in this run did not complete; refusing further writes to scope project in this run; nothing was written/);
        expect(leaks(run.seen.get("w2")!, root)).toBe(false);
        const disk = await readFile(paths.records, "utf8");
        expect(disk).toBe(seeded);
        expect(run.memoryEvents.filter((event) => event.action === "write")).toEqual([]);
        expect(run.result.status).toBe("failed");
        expect(run.result.error).toMatch(/memory_remember:w1\b/);
        expect(run.result.session).toMatchObject({ execution: "interrupted", uncommittedTools: ["memory_remember:w1"] });
        expect(await stored(root, "alpha")).toMatchObject({ execution: { state: "interrupted", reason: "uncommitted-write", uncommittedTools: ["memory_remember:w1"] } });
      } finally { await release(); helper?.kill("SIGKILL"); }
    });
  }

  it("a store lock lost while writing (core refused to publish) is still an unknown outcome for the run: not completed, session interrupted", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    // Injected at the store boundary: a real lock steal needs a writer stalled past the 10 s stale window.
    vi.spyOn(FileMemoryStore.prototype, "put").mockRejectedValueOnce(new MemoryFileLockError("lock broken by another writer", memoryScopePaths(root, "project").records, "MEMORY_LOCK_LOST"));
    const run = await turns(root, gate, "alpha", [{ id: "w", name: "memory_remember", args: { content: "LOST-LOCK-NOTE" } }]);
    expect(run.seen.get("w")).toMatch(/did not complete \(MEMORY_LOCK_LOST\); it may or may not have been stored/);
    expect(leaks(run.seen.get("w")!, root)).toBe(false);
    expect(run.result.status).toBe("failed");
    expect(run.result.session).toMatchObject({ execution: "interrupted", uncommittedTools: ["memory_remember:w"] });
  });

  it("a write refused before it started (the store stayed locked past its wait) says nothing was written and leaves the run completed", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    const { records } = memoryScopePaths(root, "project");
    await turns(root, gate, "alpha", [{ id: "s", name: "memory_remember", args: { content: "SEED-NOTE kept" } }]);
    // A lock with a fresh mtime is a live peer's. The store's 30 s wait is shortened to 300 ms for the test;
    // the refusal is the real one the store raises when its wait ends.
    const original = FileMemoryStore.prototype.put;
    vi.spyOn(FileMemoryStore.prototype, "put").mockImplementationOnce(function (this: FileMemoryStore, record, opts) {
      return original.call(this, record, { ...opts, lockTimeoutMs: 300 });
    });
    const now = new Date();
    await writeFile(`${records}.lock`, "held by a live peer");
    await utimes(`${records}.lock`, now, now);
    const run = await turns(root, gate, "alpha", [{ id: "w", name: "memory_remember", args: { content: "BUSY-NOTE never stored" } }]);
    await rm(`${records}.lock`, { force: true });
    expect(run.seen.get("w")).toMatch(/Memory scope project is busy with another writer \(its store stayed locked for \d+ ms\); nothing was written/);
    expect(leaks(run.seen.get("w")!, root)).toBe(false);
    expect(run.result.status).toBe("completed");
    expect(run.result.session?.execution).toBe("idle");
    expect(await readFile(records, "utf8")).not.toContain("BUSY-NOTE");
  });

  it("a recall that cannot read the scope names no storage path and rewrites nothing", async () => {
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    for (const damaged of ['{"foo": 1}', '"not a memory document"', '{"records": 5}']) {
      const root = await workspace();
      const records = memoryScopePaths(root, "project").records;
      await turns(root, gate, "alpha", [{ id: "s", name: "memory_remember", args: { content: "SEED-NOTE kept" } }]);
      const run = await turns(root, gate, "alpha", [
        // Replaced after the scope was opened and validated, so the recall itself meets it.
        { id: "q", name: "memory_recall", args: { query: "kept" }, before: () => writeFile(records, damaged) }
      ]);
      const recalled = run.seen.get("q")!;
      expect(recalled, damaged).toMatch(/Memory scope project: recall failed \([A-Za-z_]+\); nothing was read or written/);
      expect(leaks(recalled, root), damaged).toBe(false);
      expect(run.result.status).toBe("completed");
      expect(await readFile(records, "utf8")).toBe(damaged);
    }
  });
});
