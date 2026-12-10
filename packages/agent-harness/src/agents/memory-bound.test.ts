import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { createOmegaAgentMemoryGate, memoryScopePaths, MemoryScopeStore, projectedWriteBytes, resolveMemoryOptions } from "./memory.js";
import { OmegaAgentSessionError } from "./session-errors.js";
import type { OmegaAgentEvent, OmegaAgentMemoryGate } from "./types.js";

// memory.maxBytes is enforced on the write path (Phase 2b fix round 1, F1). Deterministic function models only.
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function workspace(): Promise<string> { const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-memory-bound-"))); dirs.push(dir); return dir; }
const size = async (file: string) => (await stat(file).catch(() => undefined))?.size ?? 0;
/** ~2,000-character notes that serialize to ~13 KB each (3-byte UTF-8 characters, stored twice). */
const cjk = (n: number) => `N${String(n).padStart(4, "0")} ${"记忆测试内容数据".repeat(249)}`;
const toolText = (request: ModelRequest, id: string) => String(request.messages.find((m) => m.role === "tool" && m.toolCallId === id)?.content ?? "");

/** One memory_remember per turn for each note, recording what every call returned. */
async function writeNotes(root: string, gate: OmegaAgentMemoryGate, sessionId: string, notes: readonly string[], maxBytes?: number) {
  const seen: string[] = [];
  const provider = functionModel({ respond: (request, { call: n }) => {
    if (n > 1) seen.push(toolText(request, `w${n - 1}`));
    return n <= notes.length ? { toolCalls: [{ id: `w${n}`, name: "memory_remember", arguments: { content: notes[n - 1]! } }] } : "done";
  } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, maxTurns: 20, maxModelCalls: 30,
    memory: { scope: "project", gate, ...(maxBytes !== undefined ? { maxBytes } : {}) } });
  const events: OmegaAgentEvent[] = [];
  try { for await (const event of handle.stream({ task: "remember the notes", sessionId })) events.push(event); }
  finally { await handle.close(); }
  return { result: (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result, seen, events };
}
async function recall(root: string, gate: OmegaAgentMemoryGate, sessionId: string, query: string, maxBytes?: number) {
  let seen = "";
  const provider = functionModel({ respond: (request, { call: n }) => {
    if (n === 1) return { toolCalls: [{ id: "q", name: "memory_recall", arguments: { query } }] };
    seen = toolText(request, "q"); return "recalled";
  } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: { scope: "project", gate, ...(maxBytes !== undefined ? { maxBytes } : {}) } });
  try { return { result: await handle.run({ task: "recall", sessionId }), seen }; } finally { await handle.close(); }
}

describe("Omega Agents memory size cap (Phase 2b)", () => {
  it("the projected growth of one write is an upper bound on what the real FileMemoryStore adds, and a tight one", async () => {
    const root = await workspace();
    const memory = resolveMemoryOptions({ scope: "project", gate: createOmegaAgentMemoryGate(), maxBytes: 256_000_000, maxRecordChars: 20_000 })!;
    const store = await MemoryScopeStore.open(root, memory, "alpha");
    const file = memoryScopePaths(root, "project").records;
    const cases: Array<[string, string, string[]]> = [
      ["first write into an empty scope", "x", []],
      ["ascii prose", "The deploy window is Friday 18:00 UTC. ".repeat(50), []],
      ["cjk", cjk(1), []],
      ["emoji", "\u{1F680}\u{1F9EA}".repeat(1_000), []],
      ["escape-heavy", "\u0001\"\\\n\t".repeat(4_000), []],
      ["five max-length tags", "tagged note", Array.from({ length: 5 }, (_, i) => `${i}${"\u0002".repeat(39)}`)],
      ["max-length session id", "y".repeat(2_000), []]
    ];
    for (const [label, content, tags] of cases) {
      const sessionId = label === "max-length session id" ? "s".repeat(64) : "alpha";
      const before = await size(file);
      await store.remember(content, tags, sessionId, undefined);
      const grew = await size(file) - before, projected = projectedWriteBytes("project", content, tags, sessionId);
      expect(grew, label).toBeGreaterThan(0);
      expect(grew, label).toBeLessThanOrEqual(projected);
      expect(projected - grew, label).toBeLessThan(2_048);
    }
  });

  it("refuses, unwritten, the note that would pass memory.maxBytes; the scope stays under the cap and the writer continues", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    const file = memoryScopePaths(root, "project").records;
    const notes = Array.from({ length: 6 }, (_, i) => cjk(i));
    const wrote = await writeNotes(root, gate, "alpha", notes, 64_000);
    expect(wrote.result.status).toBe("completed");
    const stored = wrote.seen.filter((text) => /"stored":true/.test(text)).length;
    expect(stored).toBe(4);
    for (const refused of wrote.seen.slice(stored)) {
      expect(refused).toMatch(/no room for this note.*above memory\.maxBytes 64000; nothing was written/);
      expect(refused).toMatch(/--memory-max-bytes/);
      expect(refused).not.toContain(".omega"); expect(refused).not.toContain(root);
    }
    expect(await size(file)).toBeLessThanOrEqual(64_000);
    const raw = await readFile(file, "utf8");
    expect(raw).toContain("N0003"); expect(raw).not.toContain("N0004"); expect(raw).not.toContain("N0005");
    // The writer itself (and any granted session) continues: the scope still opens and recalls.
    const next = await recall(root, gate, "alpha", "N0002 记忆测试", 64_000);
    expect(next.result.status).toBe("completed");
    expect(next.seen).toContain("N0002");
  });

  it("a scope already above memory.maxBytes is refused at open naming memory.maxBytes, and raising the cap continues the same session", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    const wrote = await writeNotes(root, gate, "alpha", Array.from({ length: 6 }, (_, i) => cjk(i)), 200_000);
    expect(wrote.seen.every((text) => /"stored":true/.test(text))).toBe(true);
    expect(await size(memoryScopePaths(root, "project").records)).toBeGreaterThan(64_000);
    const never = functionModel({ respond: () => "never" });
    const lowered = await createOmegaAgent({ provider: never, workspaceRoot: root, memory: { scope: "project", gate, maxBytes: 64_000 } });
    const error = await lowered.run({ task: "recall", sessionId: "alpha" }).then(() => undefined, (caught: unknown) => caught);
    await lowered.close();
    expect(error).toBeInstanceOf(OmegaAgentSessionError);
    const refusal = error as OmegaAgentSessionError;
    expect(refusal.code).toBe("limit");
    expect(refusal.message).toMatch(/above memory\.maxBytes 64000/);
    expect(refusal.message).not.toMatch(/maxSessionBytes/);
    expect(refusal.recovery).toMatch(/Raise memory\.maxBytes \(CLI --memory-max-bytes\)/);
    expect(refusal.recovery).not.toMatch(/remove/i);
    expect(never.calls).toBe(0);
    // maxBytes is run policy, not session identity: the raised cap continues session alpha with its notes.
    const raised = await recall(root, gate, "alpha", "N0005 记忆测试", 200_000);
    expect(raised.result.status).toBe("completed");
    expect(raised.seen).toContain("N0005");
  });

  it("concurrent writers in one process cannot both pass the size check", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate(["alpha", "beta", "gamma"].map((sessionId) => ({ sessionId, scope: "project", rights: ["read", "write"] as const })));
    const settled = await Promise.allSettled(["alpha", "beta", "gamma"].map((sessionId, i) =>
      writeNotes(root, gate, sessionId, Array.from({ length: 3 }, (_, j) => cjk(i * 10 + j)), 64_000)));
    const runs = settled.map((outcome) => { if (outcome.status === "rejected") throw outcome.reason; return outcome.value; });
    const stored = runs.flatMap((run) => run.seen).filter((text) => /"stored":true/.test(text)).length;
    expect(stored).toBe(4);
    expect(await size(memoryScopePaths(root, "project").records)).toBeLessThanOrEqual(64_000);
  });

  it("opening a scope while other writers create or replace its files is never refused as an alias", async () => {
    const memory = resolveMemoryOptions({ scope: "project", gate: createOmegaAgentMemoryGate() })!;
    // Concurrent first opens all create the identity file; an opener holding a just-replaced handle retries.
    for (let i = 0; i < 20; i++) {
      const root = await workspace();
      const opened = await Promise.allSettled(Array.from({ length: 6 }, (_, j) => MemoryScopeStore.open(root, memory, `s${j}`)));
      expect(opened.filter((o) => o.status === "rejected").map((o) => String((o as PromiseRejectedResult).reason))).toEqual([]);
    }
    // Opens racing a writer that atomically replaces memory.json on every note.
    const root = await workspace();
    const writer = await MemoryScopeStore.open(root, memory, "alpha");
    let writing = true;
    const writes = (async () => { try { for (let n = 0; n < 60; n++) await writer.remember(`note ${n} ${"z".repeat(500)}`, [], "alpha", undefined); } finally { writing = false; } })();
    const refusals: string[] = [];
    let opens = 0;
    while (writing) {
      opens++;
      await MemoryScopeStore.open(root, memory, "beta").catch((error: unknown) => { refusals.push(String(error)); });
    }
    await writes;
    expect(opens).toBeGreaterThan(5);
    expect(refusals).toEqual([]);
    // Twenty rounds of concurrent first opens plus 60 replacing writes take ~2 s alone and ~6 s beside the rest of
    // the suite on a loaded host. The test checks that no open is refused, not disk speed, so the default 5 s
    // budget does not apply.
  }, 30_000);

  it("a write blocked by another live writer's scope lock is refused as busy, naming no storage path, and steals nothing", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    const memory = resolveMemoryOptions({ scope: "project", gate })!;
    await MemoryScopeStore.open(root, memory, "alpha");
    const paths = memoryScopePaths(root, "project");
    const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const planted = JSON.stringify({ pid: helper.pid, token: "external-live-writer" });
    try {
      await writeFile(paths.writeLock, planted);
      let seen = "";
      const provider = functionModel({ respond: (request, { call: n }) => {
        if (n === 1) return { toolCalls: [{ id: "w", name: "memory_remember", arguments: { content: "BLOCKED-NOTE" } }] };
        seen = toolText(request, "w"); return "done";
      } });
      const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, toolTimeoutMs: 25_000, maxDurationMs: 60_000, memory: { scope: "project", gate } });
      const result = await handle.run({ task: "remember", sessionId: "alpha" }).finally(() => handle.close());
      expect(result.status).toBe("completed");
      expect(seen).toMatch(/Memory scope project is busy with another writer \(waited 10000 ms\); nothing was written/);
      expect(seen).not.toContain(".omega"); expect(seen).not.toContain(root); expect(seen).not.toContain("write.lock");
      expect(await readFile(paths.writeLock, "utf8")).toBe(planted);
      expect(await readFile(paths.records, "utf8").catch(() => "")).not.toContain("BLOCKED-NOTE");
    } finally { helper.kill("SIGKILL"); }
  }, 40_000);
});
