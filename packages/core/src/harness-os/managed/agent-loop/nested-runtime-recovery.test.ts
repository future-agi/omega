/**
 * Nested-runtime recovery refusals, against the REAL file-backed durable journal: a failed prior attempt, a
 * corrupt or foreign record, an unserialisable output, the error-size cap, a store that loses writes, an
 * observer that throws, and abort while queued.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FileOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "../../../durable-task-journal-store.js";
import type { RunOutput } from "../../../types.js";
import {
  createBoundedManagedNestedAgentRuntime,
  type ManagedNestedAgentRunInput,
  type ManagedNestedRunLifecycleObserver
} from "./nested-runtime.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function journal(): { path: string; store: FileOmegaDurableTaskJournalStore } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-nested-recovery2-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "journal.json");
  return { path: file, store: new FileOmegaDurableTaskJournalStore(file) };
}

const run = (agentId = "alpha", over: Partial<ManagedNestedAgentRunInput> = {}): ManagedNestedAgentRunInput => ({
  agentId, name: agentId, instructions: "Inspect.", input: `Inspect ${agentId}.`, toolNames: ["read"], sessionId: `session-${agentId}`, ...over
});
const out = (input: ManagedNestedAgentRunInput): RunOutput => ({
  id: `run-${input.agentId}`, agentId: input.agentId, sessionId: input.sessionId, content: `done-${input.agentId}`,
  messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "trace"
});
const authority = (store: OmegaDurableTaskJournalStore, over: Record<string, unknown> = {}) => ({ store, tenantId: "t", runId: "r", ...over });

describe("nested runtime construction", () => {
  it.each([0, -1, 1.5, Number.NaN])("maxConcurrentRuns %s is refused", (n) => {
    expect(() => createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: n, execute: async (i) => out(i) })).toThrow(TypeError);
  });

  it("a checkpoint store without get/save, a non-function decider and a blank tenant are refused", () => {
    const execute = async (i: ManagedNestedAgentRunInput) => out(i);
    const { store } = journal();
    expect(() => createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, execute, checkpointAuthority: { store: {} as never, tenantId: "t", runId: "r" } })).toThrow(/durable task journal store/u);
    expect(() => createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, execute, checkpointAuthority: authority(store, { decideUnfinished: "resume" }) })).toThrow(/decideUnfinished/u);
    expect(() => createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, execute, checkpointAuthority: authority(store, { tenantId: " padded" }) })).toThrow(/bounded non-empty identifier/u);
    expect(() => createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, execute, checkpointAuthority: authority(store, { runId: "x".repeat(2000) }) })).toThrow(/bounded non-empty identifier/u);
  });
});

describe("a failed child is durably terminal: the next attempt is refused, not silently re-run", () => {
  it("records the failure, rethrows it, and blocks a second attempt with the prior error", async () => {
    const { path: file, store } = journal();
    let executions = 0;
    const rt = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1, checkpointAuthority: authority(store),
      execute: async () => { executions += 1; throw new Error("provider exploded"); }
    });
    await expect(rt.run(run())).rejects.toThrow("provider exploded");
    const restarted = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1, checkpointAuthority: authority(new FileOmegaDurableTaskJournalStore(file)),
      execute: async () => { executions += 1; return out(run()); }
    });
    await expect(restarted.run(run())).rejects.toMatchObject({ code: "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED", message: expect.stringMatching(/durably failed \(provider exploded\)/u) });
    expect(executions).toBe(1);
  });

  it("caps the stored error text at 4096 bytes without splitting a multi-byte character", async () => {
    const { store } = journal();
    const rt = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1, checkpointAuthority: authority(store),
      execute: async () => { throw new Error("€".repeat(3000)); }
    });
    await expect(rt.run(run())).rejects.toThrow();
    const [record] = await store.list({ status: "failed" });
    const bytes = Buffer.byteLength(record!.error!, "utf8");
    expect(bytes).toBeLessThanOrEqual(4096);
    expect(bytes).toBeGreaterThan(4090);
    expect(record!.error!.endsWith("€")).toBe(true);
  });

  it("an execution that fails because its signal aborted is not recorded as a durable failure", async () => {
    const { store } = journal();
    const controller = new AbortController();
    const rt = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1, checkpointAuthority: authority(store),
      execute: async () => { controller.abort(new Error("stop")); throw new Error("stop"); }
    });
    await expect(rt.run(run("alpha", { signal: controller.signal }))).rejects.toThrow("stop");
    expect(await store.list({ status: "failed" })).toEqual([]);
  });

  it("if the failure cannot be durably terminalized the caller gets a recovery-blocked error, not the raw one", async () => {
    const { store } = journal();
    const failingFailureWrites: OmegaDurableTaskJournalStore = {
      save: async (input) => { if (input.status === "failed") throw new Error("disk full"); return store.save(input); },
      get: (k) => store.get(k), list: (f) => store.list(f)
    };
    const rt = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1, checkpointAuthority: authority(failingFailureWrites),
      execute: async () => { throw new Error("child failed"); }
    });
    await expect(rt.run(run())).rejects.toMatchObject({ code: "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED", message: expect.stringMatching(/could not be durably terminalized/u) });
  });
});

describe("output and record integrity", () => {
  it("refuses a child output that cannot be serialised or is over the 4 MiB receipt bound", async () => {
    const { store } = journal();
    const cyclic = out(run()) as unknown as Record<string, unknown>;
    cyclic["self"] = cyclic;
    const rt1 = createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, checkpointAuthority: authority(store), execute: async () => cyclic as unknown as RunOutput });
    await expect(rt1.run(run("a"))).rejects.toMatchObject({ message: expect.stringMatching(/not JSON serializable/u) });
    const rt2 = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1, checkpointAuthority: authority(store),
      execute: async (i) => ({ ...out(i), content: "x".repeat(4 * 1024 * 1024 + 10) })
    });
    await expect(rt2.run(run("b"))).rejects.toMatchObject({ message: expect.stringMatching(/exceeds the bounded receipt limit/u) });
  });

  it("refuses a child output that is not a run output at all", async () => {
    const { store } = journal();
    const rt = createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, checkpointAuthority: authority(store), execute: async () => ({ content: "no id" }) as unknown as RunOutput });
    await expect(rt.run(run())).rejects.toMatchObject({ message: expect.stringMatching(/invalid run output shape/u) });
  });

  it("refuses a request whose identity cannot be bounded: cycles, oversized, too deep, non-JSON", async () => {
    const { store } = journal();
    const execute = async (i: ManagedNestedAgentRunInput) => out(i);
    const rt = createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, checkpointAuthority: authority(store), execute });
    const cyc: Record<string, unknown> = {};
    cyc["me"] = cyc;
    await expect(rt.run(run("c1", { metadata: cyc as never }))).rejects.toMatchObject({ message: expect.stringMatching(/cycle/u) });
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i += 1) deep = { child: deep };
    await expect(rt.run(run("c2", { metadata: deep as never }))).rejects.toMatchObject({ message: expect.stringMatching(/depth/u) });
    await expect(rt.run(run("c3", { input: "y".repeat(1024 * 1024 + 1) }))).rejects.toMatchObject({ message: expect.stringMatching(/byte limit/u) });
    await expect(rt.run(run("c4", { metadata: { f: () => 1 } as never }))).rejects.toMatchObject({ message: expect.stringMatching(/non-JSON/u) });
    await expect(rt.run(run("c5", { metadata: Object.fromEntries(Array.from({ length: 21_000 }, (_, i) => [`k${i}`, 1])) as never }))).rejects.toMatchObject({ message: expect.stringMatching(/node limit|byte limit/u) });
  });

  it("a corrupted journal file is reported as blocked recovery, not as 'no checkpoint'", async () => {
    const { path: file, store } = journal();
    const rt = createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, checkpointAuthority: authority(store), execute: async (i) => out(i) });
    await rt.run(run());
    // The journal is append-only JSONL (#23): one line per save, and a step's last line is its record.
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
    const records = [...new Map(lines.map((record) => [record["idempotencyKey"], record])).values()];
    records[0]!["input"] = { tampered: true };
    writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
    let executed = 0;
    const again = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1, checkpointAuthority: authority(new FileOmegaDurableTaskJournalStore(file)),
      execute: async (i) => { executed += 1; return out(i); }
    });
    await expect(again.run(run())).rejects.toMatchObject({ code: "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED" });
    expect(executed).toBe(0);
  });

  it("when the claim write and the re-read both fail, the child is not executed", async () => {
    const { store } = journal();
    const dead: OmegaDurableTaskJournalStore = {
      save: async () => { throw new Error("db down"); }, get: async () => { throw new Error("db down"); }, list: (f) => store.list(f)
    };
    let executed = 0;
    const rt = createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, checkpointAuthority: authority(dead), execute: async (i) => { executed += 1; return out(i); } });
    await expect(rt.run(run())).rejects.toMatchObject({ code: "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED" });
    expect(executed).toBe(0);
  });

  it("a decider that throws or answers nonsense fails closed", async () => {
    const { path: file, store } = journal();
    const interrupted: OmegaDurableTaskJournalStore = {
      save: async (input) => { const r = await store.save(input); if (input.status === "started") throw new Error("crash after claim"); return r; },
      get: (k) => store.get(k), list: (f) => store.list(f)
    };
    await createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, checkpointAuthority: authority(interrupted), execute: async (i) => out(i) }).run(run()).catch(() => undefined);
    for (const decideUnfinished of [() => { throw new Error("x"); }, () => "yes" as never, () => undefined as never]) {
      let executed = 0;
      const rt = createBoundedManagedNestedAgentRuntime({
        maxConcurrentRuns: 1, checkpointAuthority: authority(new FileOmegaDurableTaskJournalStore(file), { decideUnfinished }),
        execute: async (i) => { executed += 1; return out(i); }
      });
      await expect(rt.run(run())).rejects.toMatchObject({ code: "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED" });
      expect(executed).toBe(0);
    }
  });
});

describe("scheduling edges", () => {
  it("an already-aborted signal is rejected before queueing and never reaches the observer", async () => {
    const events: string[] = [];
    const observer = { queued: () => events.push("queued"), started: () => events.push("started"), finished: () => events.push("finished"), failed: () => events.push("failed") } as unknown as ManagedNestedRunLifecycleObserver;
    const rt = createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, observer, execute: async (i) => out(i) });
    const controller = new AbortController();
    controller.abort();
    await expect(rt.run(run("a", { signal: controller.signal }))).rejects.toMatchObject({ name: "AbortError" });
    expect(events).toEqual([]);
  });

  it("an observer that throws on every notification never changes a run's outcome", async () => {
    const boom = () => { throw new Error("observer bug"); };
    const observer = { queued: boom, started: boom, finished: boom, failed: boom } as unknown as ManagedNestedRunLifecycleObserver;
    const rt = createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, observer, execute: async (i) => i.agentId === "bad" ? Promise.reject(new Error("real failure")) : out(i) });
    await expect(rt.run(run("ok"))).resolves.toMatchObject({ content: "done-ok" });
    await expect(rt.run(run("bad"))).rejects.toThrow("real failure");
    await expect(rt.run(run("ok2"))).resolves.toMatchObject({ content: "done-ok2" });
  });

  it("every run that emitted 'queued' emits exactly one terminal notification, including ones rejected by quarantine", async () => {
    const events: string[] = [];
    const observer: ManagedNestedRunLifecycleObserver = {
      queued: (i) => events.push(`queued:${i.agentId}`),
      started: (i) => events.push(`started:${i.agentId}`),
      finished: (i) => events.push(`finished:${i.agentId}`),
      failed: (i, _e, info) => events.push(`failed:${i.agentId}:${info.cancelled}`)
    } as ManagedNestedRunLifecycleObserver;
    const controller = new AbortController();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const rt = createBoundedManagedNestedAgentRuntime({ maxConcurrentRuns: 1, observer, execute: async (i) => { await gate; return out(i); } });
    const first = rt.run(run("first", { signal: controller.signal }));
    const second = rt.run(run("second"));
    const third = rt.run(run("third"));
    await new Promise((r) => setTimeout(r, 10));
    controller.abort(new Error("cancel active"));
    await expect(first).rejects.toThrow("cancel active");
    await expect(second).rejects.toMatchObject({ code: expect.stringMatching(/QUARANTIN/u) });
    await expect(third).rejects.toMatchObject({ code: expect.stringMatching(/QUARANTIN/u) });
    release();
    await expect(rt.run(run("later"))).rejects.toMatchObject({ code: expect.stringMatching(/QUARANTIN/u) });
    for (const id of ["first", "second", "third"]) {
      expect(events.filter((e) => e.startsWith("queued:") && e.endsWith(id))).toHaveLength(1);
      expect(events.filter((e) => /^(finished|failed):/u.test(e) && e.split(":")[1] === id)).toHaveLength(1);
    }
    expect(events).toContain("failed:second:false");
  });
});
