import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import { ModelCallLedger } from "./budget.js";
import { createOmegaAgent } from "./create.js";
import { parseStoredSession } from "./session-schema.js";
import { sessionPaths } from "./session-store.js";
import type { OmegaAgentHandle } from "./types.js";

const dirs: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function workspace(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-session-model-limit-")));
  dirs.push(dir); return dir;
}
async function open(options: Parameters<typeof createOmegaAgent>[0]): Promise<OmegaAgentHandle> {
  const handle = await createOmegaAgent({ memory: false, ...options }); handles.push(handle); return handle;
}
const inspect = (id: string) => ({ toolCalls: [{ id, name: "file_list", arguments: { path: "." } }] });
const state = async (root: string, id: string) => JSON.parse(await readFile(sessionPaths(root, id).state, "utf8"));
const parse = (value: unknown) => parseStoredSession(value, { maxMessages: 400, maxTodoItems: 20 });

describe("Omega Agents session model-call limit", () => {
  it("persists a limit of 3 across handles: the second run gets only 1 call and subsequent runs get none", async () => {
    const root = await workspace();
    const first = scriptedModel({ turns: [inspect("first"), "first answer"] });
    const a = await open({ provider: first, workspaceRoot: root, maxSessionModelCalls: 3 });
    expect(await a.run({ task: "Inspect once.", sessionId: "shared" })).toMatchObject({ status: "completed", modelCalls: 2 });
    expect((await state(root, "shared")).modelCalls).toBe(2);
    await a.close();

    const second = scriptedModel({ turns: [inspect("second"), "must not be requested"] });
    const b = await open({ provider: second, workspaceRoot: root, maxSessionModelCalls: 3 });
    const stopped = await b.run({ task: "Inspect again.", sessionId: "shared" });
    expect(stopped).toMatchObject({ status: "budget_exhausted", modelCalls: 1, session: { durable: true, execution: "idle" } });
    expect(stopped.error).toMatch(/session.*maxSessionModelCalls.*3/i);
    expect(stopped.budget).toMatchObject({ dimension: "model_calls", limit: 3, used: 3 });
    expect(stopped.budget?.continuation).toMatch(/raise maxSessionModelCalls.*3/);
    expect(second.calls).toBe(1);
    expect((await state(root, "shared")).modelCalls).toBe(3);
    expect(await b.run({ task: "No allowance left.", sessionId: "shared" })).toMatchObject({ status: "budget_exhausted", modelCalls: 0 });
    expect(second.calls).toBe(1);
    expect((await state(root, "shared")).modelCalls).toBe(3);
  });

  it("stops an exhausted session before compacting due restored history without new provider calls", async () => {
    const root = await workspace();
    const answer = "Earlier conversation detail. ".repeat(40);
    const seed = await open({ provider: scriptedModel({ turns: [answer, answer, answer] }), workspaceRoot: root,
      maxSessionModelCalls: 3, context: { compaction: { atMessages: 200, keepRecentMessages: 2 } } });
    for (const task of ["One.", "Two.", "Three."]) {
      expect(await seed.run({ task, sessionId: "compact-spent" })).toMatchObject({ status: "completed", modelCalls: 1 });
    }
    await seed.close();
    const before = await state(root, "compact-spent");
    expect(before.history).toHaveLength(6);
    expect(before.modelCalls).toBe(3);

    // Six messages with a substantial older span are due at this threshold; no explicit summary cap.
    const provider = scriptedModel({ turns: ["must not summarize or answer"] });
    const handle = await open({ provider, workspaceRoot: root, maxSessionModelCalls: 3,
      context: { compaction: { atMessages: 6, keepRecentMessages: 2 } } });
    const stopped = await handle.run({ task: "Continue.", sessionId: "compact-spent" });
    expect(stopped).toMatchObject({ status: "budget_exhausted", modelCalls: 0,
      session: { durable: true, execution: "idle", restoredMessages: 6 },
      budget: { dimension: "model_calls", limit: 3, used: 3 }, context: { compactions: 0, summarizerCalls: 0 } });
    expect(stopped.error).toMatch(/session.*maxSessionModelCalls.*3/i);
    expect(stopped.budget?.reason).toMatch(/maxSessionModelCalls.*3/);
    expect(stopped.context?.refusal).toBeUndefined();
    expect(provider.calls).toBe(0);
    expect(await state(root, "compact-spent")).toMatchObject({ history: before.history, modelCalls: 3 });
  });

  it("keeps a different session independent on the same handle", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: ["alpha", "beta"] });
    const handle = await open({ provider, workspaceRoot: root, maxSessionModelCalls: 1 });
    expect((await handle.run({ task: "One.", sessionId: "alpha" })).status).toBe("completed");
    expect((await handle.run({ task: "Two.", sessionId: "alpha" })).status).toBe("budget_exhausted");
    expect((await handle.run({ task: "Fresh.", sessionId: "beta" })).status).toBe("completed");
    expect(provider.calls).toBe(2);
    expect((await state(root, "alpha")).modelCalls).toBe(1);
    expect((await state(root, "beta")).modelCalls).toBe(1);
  });

  it("leaves session calls uncapped when the option is absent", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [inspect("a"), "one", inspect("b"), "two"] });
    const handle = await open({ provider, workspaceRoot: root, maxModelCalls: 2 });
    for (const task of ["One.", "Two."]) {
      expect(await handle.run({ task, sessionId: "uncapped" })).toMatchObject({ status: "completed", modelCalls: 2 });
    }
    expect(provider.calls).toBe(4);
  });

  it("loads a session saved without the counter as zero without changing its fingerprint", async () => {
    const root = await workspace();
    const seed = await open({ provider: scriptedModel({ turns: ["legacy answer"] }), workspaceRoot: root });
    await seed.run({ task: "Seed.", sessionId: "legacy" }); await seed.close();
    const legacy = await state(root, "legacy");
    delete legacy.modelCalls;
    expect(parse(legacy).modelCalls).toBe(0);
    await writeFile(sessionPaths(root, "legacy").state, JSON.stringify(legacy));
    const provider = scriptedModel({ turns: [inspect("next"), "new answer"] });
    const handle = await open({ provider, workspaceRoot: root, maxSessionModelCalls: 2 });
    expect(await handle.run({ task: "Continue.", sessionId: "legacy" })).toMatchObject({ status: "completed", modelCalls: 2 });
    expect(provider.calls).toBe(2);
    expect(await state(root, "legacy")).toMatchObject({ modelCalls: 2, fingerprint: legacy.fingerprint });
  });

  it("keeps the per-run ceiling when it is smaller than the session remainder", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [inspect("read"), "not requested"] });
    const handle = await open({ provider, workspaceRoot: root, maxModelCalls: 1, maxSessionModelCalls: 10 });
    const result = await handle.run({ task: "Inspect.", sessionId: "run-cap" });
    expect(result).toMatchObject({ status: "budget_exhausted", modelCalls: 1, budget: { dimension: "model_calls", limit: 1, used: 1 } });
    expect(result.budget?.continuation).toContain("raise maxModelCalls");
    expect(result.error).not.toContain("maxSessionModelCalls");
    expect((await state(root, "run-cap")).modelCalls).toBe(1);
  });

  it("allows changing the session limit without resetting usage or changing session identity", async () => {
    const root = await workspace();
    const first = await open({ provider: scriptedModel({ turns: ["one"] }), workspaceRoot: root, maxSessionModelCalls: 1 });
    await first.run({ task: "One.", sessionId: "raise" }); await first.close();
    const before = await state(root, "raise");
    const provider = scriptedModel({ turns: ["two"] });
    const second = await open({ provider, workspaceRoot: root, maxSessionModelCalls: 2 });
    expect((await second.run({ task: "Two.", sessionId: "raise" })).status).toBe("completed");
    expect((await second.run({ task: "Three.", sessionId: "raise" })).status).toBe("budget_exhausted");
    expect(await state(root, "raise")).toMatchObject({ modelCalls: 2, fingerprint: before.fingerprint });
    expect(provider.calls).toBe(1);
  });

  it("persists suspended calls and counts only new calls when the logical run resumes", async () => {
    const root = await workspace();
    const first = scriptedModel({ turns: [{ toolCalls: [{ id: "write", name: "file_write", arguments: { path: "note.txt", content: "ok" } }] }] });
    const a = await open({ provider: first, workspaceRoot: root, durableApprovals: true, maxSessionModelCalls: 3 });
    const suspended = await a.run({ task: "Write a note.", sessionId: "resume" });
    expect(suspended.status).toBe("suspended");
    expect((await state(root, "resume")).modelCalls).toBe(1);
    await a.close();
    const second = scriptedModel({ turns: ["written", "another answer"] });
    const b = await open({ provider: second, workspaceRoot: root, durableApprovals: true, maxSessionModelCalls: 3 });
    expect(await b.run({ sessionId: "resume", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } }))
      .toMatchObject({ status: "completed", modelCalls: 2 });
    expect((await state(root, "resume")).modelCalls).toBe(2);
    expect((await b.run({ task: "Another.", sessionId: "resume" })).status).toBe("completed");
    expect((await b.run({ task: "Spent.", sessionId: "resume" })).status).toBe("budget_exhausted");
    expect(second.calls).toBe(2);
    expect((await state(root, "resume")).modelCalls).toBe(3);
  });

  it("executes a resumed pending tool turn at the session cap without a new model call", async () => {
    const root = await workspace();
    const first = scriptedModel({ turns: [{ toolCalls: [{ id: "write", name: "file_write", arguments: { path: "note.txt", content: "ok" } }] }] });
    const a = await open({ provider: first, workspaceRoot: root, durableApprovals: true, maxSessionModelCalls: 1,
      context: { compaction: true } });
    const suspended = await a.run({ task: "Write a note.", sessionId: "resume-spent" });
    expect(suspended).toMatchObject({ status: "suspended", modelCalls: 1 });
    await a.close();

    const second = scriptedModel({ turns: ["must not be requested"] });
    const b = await open({ provider: second, workspaceRoot: root, durableApprovals: true, maxSessionModelCalls: 1,
      context: { compaction: true } });
    const stopped = await b.run({ sessionId: "resume-spent",
      resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } });
    expect(stopped).toMatchObject({ status: "budget_exhausted", modelCalls: 1,
      session: { durable: true, execution: "idle" }, budget: { dimension: "model_calls", limit: 1, used: 1 } });
    expect(stopped.error).toMatch(/maxSessionModelCalls.*1/);
    expect(await readFile(path.join(root, "note.txt"), "utf8")).toBe("ok");
    expect(second.calls).toBe(0);
    expect((await state(root, "resume-spent")).modelCalls).toBe(1);
  });

  it("retains a failed model request in the session total", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [() => { throw new Error("provider failed"); }] });
    const handle = await open({ provider, workspaceRoot: root, maxSessionModelCalls: 1 });
    expect(await handle.run({ task: "Attempt.", sessionId: "failed" })).toMatchObject({ status: "failed", modelCalls: 1 });
    expect((await state(root, "failed")).modelCalls).toBe(1);
    expect(await handle.run({ task: "Retry.", sessionId: "failed" })).toMatchObject({ status: "budget_exhausted", modelCalls: 0 });
    expect(provider.calls).toBe(1);
  });

  it("persists model calls at committed tool-turn boundaries", async () => {
    const root = await workspace();
    const counts: number[] = [];
    const provider = scriptedModel({ turns: [inspect("read"), async () => {
      counts.push((await state(root, "boundary")).modelCalls); return "done";
    }] });
    const handle = await open({ provider, workspaceRoot: root, maxSessionModelCalls: 2 });
    expect((await handle.run({ task: "Inspect.", sessionId: "boundary" })).status).toBe("completed");
    expect(counts).toEqual([1]);
    expect((await state(root, "boundary")).modelCalls).toBe(2);
  });

  it("shares the remaining session allowance with helpers and resumed runtime calls", () => {
    const ledger = new ModelCallLedger(10, 2, { limit: 5, used: 3 });
    expect(ledger.limit).toBe(4);
    expect(ledger.claimHelper()).toBe(true);
    expect(ledger.claimHelper()).toBe(false);
    ledger.claimRuntime(1);
    expect(ledger.used).toBe(4);
    expect(ledger.sessionExhaustion).toEqual({ limit: 5, used: 5 });
    expect(() => ledger.claimRuntime(2)).toThrow(/maxSessionModelCalls.*5/);
  });

  it("allows a zero session cap without dispatch and leaves ephemeral runs independent", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: ["ephemeral answer"] });
    const local = await open({ provider, workspaceRoot: root, maxSessionModelCalls: 0 });
    expect(await local.run({ task: "No calls.", sessionId: "zero" })).toMatchObject({ status: "budget_exhausted", modelCalls: 0 });
    expect(provider.calls).toBe(0);
    const ephemeral = await open({ provider, workspaceRoot: root, persistence: "ephemeral", maxSessionModelCalls: 0 });
    expect((await ephemeral.run("Independent.")).status).toBe("completed");
    expect(provider.calls).toBe(1);
  });

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects an invalid session call limit %s before dispatch", async (maxSessionModelCalls) => {
    const provider = scriptedModel({ turns: ["not requested"] });
    await expect(open({ provider, workspaceRoot: await workspace(), maxSessionModelCalls })).rejects.toThrow(/maxSessionModelCalls/);
    expect(provider.calls).toBe(0);
  });

  it("rejects malformed stored counters instead of resetting them", async () => {
    const root = await workspace();
    const handle = await open({ provider: scriptedModel({ turns: ["seed"] }), workspaceRoot: root });
    await handle.run({ task: "Seed.", sessionId: "invalid" });
    const stored = await state(root, "invalid");
    for (const modelCalls of [null, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parse({ ...stored, modelCalls })).toThrow(/modelCalls/);
    }
  });
});
