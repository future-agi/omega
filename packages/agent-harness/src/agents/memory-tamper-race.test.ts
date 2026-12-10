import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { MemoryWriteLedger } from "./memory-ledger.js";
import { createOmegaAgentMemoryGate, memoryScopePaths, MemoryScopeStore, resolveMemoryOptions } from "./memory.js";
import type { OmegaAgentEvent, OmegaAgentMemoryGate, OmegaAgentRunResult } from "./types.js";

// L6 (tampering): memory.json swapped for a symlink to an outside document right after a recall's bounded,
// link-free read. A recall must search exactly the bytes that read returned, so the swap can never be followed.
// The swap is placed deterministically (at the close of the harness's own O_NOFOLLOW read of memory.json) and
// then raced for real by a separate process. Deterministic function models only.
const hook = vi.hoisted(() => ({ afterRecordsRead: undefined as undefined | ((file: string) => void) }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const file = String(args[0]), after = hook.afterRecordsRead;
    if (after !== undefined && path.basename(file) === "memory.json") {
      hook.afterRecordsRead = undefined;
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); after(file); };
    }
    return handle;
  } };
});

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  hook.afterRecordsRead = undefined;
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function temp(prefix: string): Promise<string> { const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix))); dirs.push(dir); return dir; }
const SECRET = "OUTSIDE-SECRET-7731";
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
const toolText = (request: ModelRequest, id: string) => String(request.messages.find((m) => m.role === "tool" && m.toolCallId === id)?.content ?? "");
const leaks = (text: string, root: string) => text.includes(root) || /\.omega|memory\.json|write\.lock/.test(text);
type Turn = { calls: Array<[string, "memory_recall" | "memory_remember", JsonObject]>; before?: () => Promise<void> | void };

/** Runs `plan` (one turn per entry) in session `sessionId`; returns what each call gave the model and the memory events. */
async function turns(root: string, gate: OmegaAgentMemoryGate, sessionId: string, plan: readonly Turn[], extra: { maxToolCalls?: number } = {}) {
  const seen = new Map<string, string>();
  const provider = functionModel({ respond: async (request, { call: n }) => {
    for (const [id] of plan[n - 2]?.calls ?? []) seen.set(id, toolText(request, id));
    const turn = plan[n - 1];
    if (turn === undefined) return "done";
    await turn.before?.();
    return { toolCalls: turn.calls.map(([id, name, args]) => call(id, name, args)) };
  } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, ...extra, memory: { scope: "project", gate } });
  const events: OmegaAgentEvent[] = [];
  try { for await (const event of handle.stream({ task: "use memory", sessionId })) events.push(event); }
  finally { await handle.close(); }
  const result = (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result as OmegaAgentRunResult;
  return { result, seen, recallIds: events.flatMap((event) => event.type === "memory" && event.action === "recall" ? event.ids : []) };
}

/** A scope holding two genuine notes, and an outside, valid memory document holding a secret note. */
async function seeded() {
  const root = await temp("omega-agents-tamper-race-"), outsideDir = await temp("omega-agents-tamper-outside-");
  const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
  const seed = await turns(root, gate, "alpha", [{ calls: [["s0", "memory_remember", { content: "GENUINE-NOTE alpha" }], ["s1", "memory_remember", { content: "GENUINE-NOTE beta" }]] }]);
  expect(seed.result.status).toBe("completed");
  const records = memoryScopePaths(root, "project").records;
  const genuine = readFileSync(records, "utf8");
  const doc = JSON.parse(genuine) as { records: Array<Record<string, unknown>> };
  const outside = path.join(outsideDir, "outside.json");
  writeFileSync(outside, JSON.stringify({ ...doc, records: [{ ...doc.records[0], id: "mem_outside_secret", content: `${SECRET} GENUINE-NOTE outside` }] }));
  return { root, gate, records, genuine, genuineIds: doc.records.map((record) => String(record.id)), outside };
}

describe("Omega Agents memory recall against a racing symlink swap (L6)", () => {
  it("a swap placed right after the recall's link-free read is never followed: the recall answers from the bytes that read returned", async () => {
    const s = await seeded();
    const swap = (file: string) => { renameSync(file, `${file}.genuine`); symlinkSync(s.outside, file); };
    const restore = () => { rmSync(s.records, { force: true }); renameSync(`${s.records}.genuine`, s.records); };
    let swapped = false;
    const run = await turns(s.root, s.gate, "alpha", [
      { calls: [["q", "memory_recall", { query: `${SECRET} GENUINE-NOTE`, limit: 5 }]], before: () => { hook.afterRecordsRead = (file) => { swap(file); swapped = true; }; } },
      { calls: [["q2", "memory_recall", { query: `${SECRET} GENUINE-NOTE`, limit: 5 }]], before: restore }
    ]);
    expect(swapped).toBe(true);
    const recalled = run.seen.get("q")!;
    expect(recalled).toContain("GENUINE-NOTE alpha");
    expect(recalled).not.toContain(SECRET);
    expect(recalled).not.toContain("mem_outside_secret");
    expect(leaks(recalled, s.root)).toBe(false);
    expect(run.seen.get("q2")).toContain("GENUINE-NOTE beta");
    for (const id of run.recallIds) expect(s.genuineIds).toContain(id);
    expect(run.result.status).toBe("completed");
    expect(readFileSync(s.records, "utf8")).toBe(s.genuine);
    expect(readFileSync(s.outside, "utf8")).toContain(SECRET);
  });

  it.skipIf(process.platform === "win32")("a separate process flipping memory.json between the real document and a symlink to an outside document: no recall returns the outside note, its id or a path", async () => {
    const s = await seeded();
    const flipper = `
      const fs = require("node:fs");
      const [file, outside, genuine] = process.argv.slice(1);
      const a = file + ".flipA", b = file + ".flipB";
      let flips = 0;
      process.stdout.write("flipping\\n");
      while (!fs.existsSync(file + ".stop")) {
        try { fs.writeFileSync(a, genuine); fs.renameSync(a, file); fs.rmSync(b, { force: true }); fs.symlinkSync(outside, b); fs.renameSync(b, file); flips++; } catch {}
      }
      fs.rmSync(b, { force: true }); fs.writeFileSync(a, genuine); fs.renameSync(a, file);
      process.stdout.write(JSON.stringify({ flips }) + "\\n");`;
    let child: ChildProcess | undefined;
    let flips = 0, closed = false;
    const start = async () => {
      child = spawn(process.execPath, ["-e", flipper, s.records, s.outside, s.genuine], { stdio: ["ignore", "pipe", "inherit"] });
      children.push(child);
      child.once("close", () => { closed = true; });
      const lines = createInterface({ input: child.stdout! });
      await new Promise<void>((resolve) => lines.once("line", () => resolve()));
      lines.on("line", (line) => { flips = (JSON.parse(line) as { flips: number }).flips; });
    };
    const stop = async () => {
      writeFileSync(`${s.records}.stop`, "");
      // "close", not "exit": the final flip count arrives on stdout, which may drain after the process exits.
      if (child !== undefined && !closed) await new Promise((resolve) => child!.once("close", resolve));
      rmSync(`${s.records}.stop`, { force: true });
    };
    const recalls = (turn: number): Turn["calls"] => Array.from({ length: 5 }, (_, i) => [`q${turn}_${i}`, "memory_recall", { query: `${SECRET} GENUINE-NOTE`, limit: 5 }]);
    const plan: Turn[] = Array.from({ length: 7 }, (_, turn) => ({ calls: recalls(turn), ...(turn === 0 ? { before: start } : {}) }));
    plan.push({ calls: [["last", "memory_recall", { query: "GENUINE-NOTE", limit: 5 }]], before: stop });
    let run: Awaited<ReturnType<typeof turns>>;
    try { run = await turns(s.root, s.gate, "alpha", plan, { maxToolCalls: 40 }); } finally { await stop(); }
    expect(flips).toBeGreaterThan(0);
    const texts = [...run.seen.entries()].filter(([id]) => id !== "last").map(([, text]) => text);
    expect(texts).toHaveLength(35);
    for (const text of texts) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("mem_outside_secret");
      expect(leaks(text, s.root)).toBe(false);
      // Either the genuine notes, or a refusal naming only an error code (the read met the symlink).
      expect(text).toMatch(/GENUINE-NOTE|recall failed \([A-Za-z_]+\); nothing was read or written/);
    }
    for (const id of run.recallIds) expect(s.genuineIds).toContain(id);
    expect(run.seen.get("last")).toContain("GENUINE-NOTE alpha");
    expect(existsSync(`${s.records}.flipB`)).toBe(false);
    expect(await readFile(s.records, "utf8")).toBe(s.genuine);
  }, 60_000);
});

describe("Omega Agents memory: after an unknown outcome the run refuses further writes (F4)", () => {
  it("the ledger refuses writes once a write was stopped while running, reported timed out, or ended unknown", async () => {
    const timedOut = new MemoryWriteLedger();
    expect(timedOut.refusesWrites).toBe(false);
    await timedOut.track("a", async () => "id", () => false);
    expect(timedOut.refusesWrites).toBe(false);
    timedOut.reported("b", false, true);
    expect(timedOut.refusesWrites).toBe(true);

    // Core's tool timeout aborts the call's signal the instant it fires: refused at once, while the body still runs.
    const stopped = new MemoryWriteLedger(), controller = new AbortController();
    let finish!: () => void;
    const pending = stopped.track("c", () => new Promise<string>((resolve) => { finish = () => resolve("id"); }), () => false, controller.signal);
    expect(stopped.refusesWrites).toBe(false);
    controller.abort(new Error("Tool memory_remember timed out after 300 ms."));
    expect(stopped.refusesWrites).toBe(true);
    finish(); await pending;
    expect(stopped.refusesWrites).toBe(true);

    const unknown = new MemoryWriteLedger();
    await expect(unknown.track("d", () => Promise.reject(new Error("EFBIG")), () => false)).rejects.toThrow("EFBIG");
    expect(unknown.refusesWrites).toBe(true);
    const refused = new MemoryWriteLedger();
    await expect(refused.track("e", () => Promise.reject(new Error("no room")), () => true)).rejects.toThrow("no room");
    expect(refused.refusesWrites).toBe(false);
  });

  it("a write queued behind the scope lock is refused once it holds the lock when the run already has an unknown outcome", async () => {
    const root = await temp("omega-agents-refuse-after-unknown-");
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    const memory = resolveMemoryOptions({ scope: "project", gate })!;
    const store = await MemoryScopeStore.open(root, memory, "alpha");
    await expect(store.remember("QUEUED-NOTE", [], "alpha", undefined, () => true))
      .rejects.toThrow(/An earlier memory write in this run did not complete; refusing further writes to scope project in this run; nothing was written/);
    expect(existsSync(memoryScopePaths(root, "project").records)).toBe(false);
    await expect(store.remember("FRESH-NOTE", [], "alpha", undefined, () => false)).resolves.toMatch(/^mem_/);
  });
});
