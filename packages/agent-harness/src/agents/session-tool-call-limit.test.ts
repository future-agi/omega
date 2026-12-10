import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import type { CreateOmegaAgentOptions, OmegaAgentEvent, OmegaAgentHandle } from "./types.js";
import { sessionPaths } from "./session-store.js";

const dirs: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function workspace(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-session-tool-limit-")));
  dirs.push(dir); return dir;
}
async function open(options: CreateOmegaAgentOptions & { readonly maxSessionToolCalls?: number }): Promise<OmegaAgentHandle> {
  const { createOmegaAgent } = await import("./create.js");
  const handle = await createOmegaAgent(options); handles.push(handle); return handle;
}
const inspect = (id: string) => ({ toolCalls: [{ id, name: "file_list", arguments: { path: "." } }] });
const write = (id: string) => ({ id, name: "file_write", arguments: { path: `${id}.txt`, content: id } });
const state = async (root: string, id: string) => JSON.parse(await readFile(sessionPaths(root, id).state, "utf8"));
async function parse(value: unknown) {
  const { parseStoredSession } = await import("./session-schema.js");
  return parseStoredSession(value, { maxMessages: 400, maxTodoItems: 20 }) as { readonly toolCalls?: number };
}
async function runEvents(handle: OmegaAgentHandle, sessionId: string) {
  const events: OmegaAgentEvent[] = [];
  for await (const event of handle.stream({ task: "Inspect.", sessionId })) events.push(event);
  const finish = events.at(-1);
  expect(finish?.type).toBe("finish");
  if (finish?.type !== "finish") throw new Error("missing finish");
  return { events, result: finish.result };
}

describe("Omega Agents session tool-call limit", () => {
  it("persists executed calls across handles, stops at the cap, and permits a raised cap without changing identity", async () => {
    const root = await workspace();
    const a = await open({ provider: scriptedModel({ turns: [inspect("a"), "one"] }), workspaceRoot: root, memory: false, maxSessionToolCalls: 2 });
    expect(await a.run({ task: "One.", sessionId: "shared" })).toMatchObject({ status: "completed", modelCalls: 2, toolCalls: 1 });
    const before = await state(root, "shared");
    expect(before.toolCalls).toBe(1);
    await a.close();
    const provider = scriptedModel({ turns: [inspect("b"), inspect("blocked"), inspect("blocked-again")] });
    const b = await open({ provider, workspaceRoot: root, memory: false, maxSessionToolCalls: 2 });
    const stopped = await runEvents(b, "shared");
    expect(stopped.result).toMatchObject({ status: "budget_exhausted", budget: { dimension: "tool_calls", limit: 2, used: 2 } });
    expect(stopped.result.error).toMatch(/maxSessionToolCalls.*2/);
    expect(stopped.result.budget?.continuation).toMatch(/raise maxSessionToolCalls.*2/);
    expect(stopped.events.filter((event) => event.type === "tool-start")).toHaveLength(1);
    expect((await state(root, "shared")).toolCalls).toBe(2);
    expect((await b.run({ task: "Spent.", sessionId: "shared" })).status).toBe("budget_exhausted");
    expect((await state(root, "shared")).toolCalls).toBe(2);
    await b.close();
    const c = await open({ provider: scriptedModel({ turns: [inspect("c"), "three"] }), workspaceRoot: root, memory: false, maxSessionToolCalls: 3 });
    expect((await c.run({ task: "Raise.", sessionId: "shared" })).status).toBe("completed");
    expect(await state(root, "shared")).toMatchObject({ toolCalls: 3, fingerprint: before.fingerprint });
  });

  it("guards concurrent calls without admitting more starts than the remainder", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [{ toolCalls: [inspect("a").toolCalls[0]!, inspect("b").toolCalls[0]!, inspect("c").toolCalls[0]!] }, "done"] });
    const handle = await open({ provider, workspaceRoot: root, memory: false, maxSessionToolCalls: 1, toolConcurrency: 3 });
    const { result, events } = await runEvents(handle, "parallel");
    expect(result.status).toBe("budget_exhausted");
    expect(events.filter((event) => event.type === "tool-start")).toHaveLength(1);
    expect((await state(root, "parallel")).toolCalls).toBe(1);
  });

  it("blocks the next approved write before its body executes", async () => {
    const root = await workspace();
    const handle = await open({ provider: scriptedModel({ turns: [{ toolCalls: [write("first"), write("blocked")] }, "done"] }),
      workspaceRoot: root, memory: false, approval: () => true, maxSessionToolCalls: 1 });
    const result = await handle.run({ task: "Write.", sessionId: "writes" });
    expect(result.status).toBe("budget_exhausted");
    expect(result.budget?.completedWrites).toEqual(["file_write:first"]);
    expect(result.budget?.uncertainWrites).toEqual([]);
    expect(await readFile(path.join(root, "first.txt"), "utf8")).toBe("first");
    await expect(readFile(path.join(root, "blocked.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await state(root, "writes")).toolCalls).toBe(1);
  });

  it("loads old sessions as zero, omits zero on disk, and persists the first call at a turn boundary", async () => {
    const root = await workspace();
    const seed = await open({ provider: scriptedModel({ turns: ["legacy"] }), workspaceRoot: root, memory: false });
    await seed.run({ task: "Seed.", sessionId: "legacy" }); await seed.close();
    const legacy = await state(root, "legacy"); delete legacy.toolCalls;
    expect((await parse(legacy)).toolCalls ?? 0).toBe(0);
    await writeFile(sessionPaths(root, "legacy").state, JSON.stringify(legacy));
    const observed: unknown[] = [];
    const provider = scriptedModel({ turns: [inspect("next"), async () => { observed.push((await state(root, "legacy")).toolCalls); return "done"; }] });
    const handle = await open({ provider, workspaceRoot: root, memory: false, maxSessionToolCalls: 1 });
    expect((await handle.run({ task: "Continue.", sessionId: "legacy" })).status).toBe("completed");
    expect(observed).toEqual([1]);
    expect(await state(root, "legacy")).toMatchObject({ toolCalls: 1, fingerprint: legacy.fingerprint });
    const empty = await open({ provider: scriptedModel({ turns: ["empty", "still empty"] }), workspaceRoot: root, memory: false });
    await empty.run({ task: "No tools.", sessionId: "empty" });
    await empty.run({ task: "No tools again.", sessionId: "empty" });
    expect(Object.hasOwn(await state(root, "empty"), "toolCalls")).toBe(false);
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, "1", true])("rejects invalid maxSessionToolCalls %s at creation", async (value) => {
    const provider = scriptedModel({ turns: ["unused"] });
    await expect(open({ provider, workspaceRoot: await workspace(), memory: false, maxSessionToolCalls: value as number })).rejects.toThrow(/maxSessionToolCalls/);
    expect(provider.calls).toBe(0);
  });

  it("reads only an own option field and accepts the maximum safe integer", async () => {
    const root = await workspace();
    const options = Object.assign(Object.create({ get maxSessionToolCalls() { throw new Error("inherited option read"); } }), {
      provider: scriptedModel({ turns: [inspect("a"), "one", inspect("b"), "two"] }), workspaceRoot: root, memory: false
    }) as CreateOmegaAgentOptions;
    const handle = await open(options);
    for (const task of ["One.", "Two."]) expect((await handle.run({ task, sessionId: "own" })).status).toBe("completed");
    expect((await state(root, "own")).toolCalls).toBe(2);
    const max = await open({ provider: scriptedModel({ turns: [inspect("max"), "done"] }), workspaceRoot: root, memory: false, maxSessionToolCalls: Number.MAX_SAFE_INTEGER });
    expect((await max.run({ task: "Max.", sessionId: "max" })).status).toBe("completed");
    expect((await state(root, "max")).toolCalls).toBe(1);
  });

  it("leaves ephemeral runs uncapped and named sessions independent", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [inspect("a"), inspect("b"), "done", inspect("c"), "done"] });
    const ephemeral = await open({ provider, workspaceRoot: root, memory: false, persistence: "ephemeral", maxSessionToolCalls: 1 });
    expect(await ephemeral.run("Independent.")).toMatchObject({ status: "completed", toolCalls: 2 });
    expect((await ephemeral.run("Again.")).status).toBe("completed");
    const named = await open({ provider: scriptedModel({ turns: [inspect("one"), "one", inspect("two"), "two", inspect("spent")] }),
      workspaceRoot: root, memory: false, maxSessionToolCalls: 1 });
    for (const sessionId of ["alpha", "beta"]) {
      expect((await named.run({ task: "Inspect.", sessionId })).status).toBe("completed");
      expect((await state(root, sessionId)).toolCalls).toBe(1);
    }
    expect((await named.run({ task: "Spent.", sessionId: "alpha" })).status).toBe("budget_exhausted");
  });

  it("counts executions rather than denied, unknown, or merely planned calls", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [{ toolCalls: [write("denied"), { id: "unknown", name: "not_a_tool", arguments: {} }] }, inspect("allowed"), "done"] });
    const handle = await open({ provider, workspaceRoot: root, memory: false, maxSessionToolCalls: 1 });
    expect(await handle.run({ task: "Try tools.", sessionId: "denied" })).toMatchObject({ status: "completed", toolCalls: 3 });
    expect((await state(root, "denied")).toolCalls).toBe(1);
    await expect(readFile(path.join(root, "denied.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains failed executions and leaves model-call limits unchanged", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "missing", name: "file_read", arguments: { path: "missing.txt" } }] }, "not requested"] });
    const handle = await open({ provider, workspaceRoot: root, memory: false, maxSessionToolCalls: 4, maxSessionModelCalls: 1 });
    const result = await handle.run({ task: "Read.", sessionId: "failed" });
    expect(result).toMatchObject({ status: "budget_exhausted", modelCalls: 1, budget: { dimension: "model_calls", limit: 1, used: 1 } });
    expect(result.error).toContain("maxSessionModelCalls");
    expect(provider.calls).toBe(1);
    expect(await state(root, "failed")).toMatchObject({ modelCalls: 1, toolCalls: 1 });
  });

  it("keeps planned per-run limits separate and does not charge a rejected batch", async () => {
    const root = await workspace();
    const handle = await open({ provider: scriptedModel({ turns: [inspect("one"), inspect("blocked")] }), workspaceRoot: root,
      memory: false, maxToolCalls: 1, maxSessionToolCalls: 10 });
    const result = await handle.run({ task: "Inspect.", sessionId: "run-cap" });
    expect(result).toMatchObject({ status: "budget_exhausted", budget: { dimension: "tool_calls", limit: 1 } });
    expect(result.budget?.continuation).toContain("raise maxToolCalls");
    expect(result.error).not.toContain("maxSessionToolCalls");
    expect((await state(root, "run-cap")).toolCalls).toBe(1);
  });

  it("does not charge suspended tools and counts each resumed execution once", async () => {
    const root = await workspace();
    const a = await open({ provider: scriptedModel({ turns: [inspect("read"), { toolCalls: [write("write")] }] }),
      workspaceRoot: root, memory: false, durableApprovals: true, maxSessionToolCalls: 2 });
    const suspended = await a.run({ task: "Read then write.", sessionId: "resume" });
    expect(suspended.status).toBe("suspended");
    expect((await state(root, "resume")).toolCalls).toBe(1); await a.close();
    const b = await open({ provider: scriptedModel({ turns: ["written", inspect("blocked")] }), workspaceRoot: root,
      memory: false, durableApprovals: true, maxSessionToolCalls: 2 });
    expect((await b.run({ sessionId: "resume", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } })).status).toBe("completed");
    expect(await readFile(path.join(root, "write.txt"), "utf8")).toBe("write");
    expect((await state(root, "resume")).toolCalls).toBe(2);
    expect((await b.run({ task: "Spent.", sessionId: "resume" })).status).toBe("budget_exhausted");
    expect((await state(root, "resume")).toolCalls).toBe(2);
  });

  it("shares the execution allowance with delegated specialists", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "delegate", name: "omega_delegate", arguments: { agent: "reader", task: "List files." } }] },
      inspect("child"), inspect("blocked-child"), "done"] });
    const handle = await open({ provider, workspaceRoot: root, memory: false, maxSessionToolCalls: 2,
      delegation: { subagents: [{ name: "reader", description: "Reads files", instructions: "List the files." }] } });
    const result = await handle.run({ task: "Delegate.", sessionId: "child" });
    expect(result).toMatchObject({ status: "budget_exhausted", budget: { dimension: "tool_calls", limit: 2, used: 2 } });
    expect(result.error).toContain("maxSessionToolCalls");
    expect((await state(root, "child")).toolCalls).toBe(2);
  });

  it("counts reserved handoffs and blocks transfer after the session allowance is spent", async () => {
    const root = await workspace();
    const transfer = { toolCalls: [{ id: "transfer", name: "omega_handoff", arguments: { agent: "reader", reason: "Read files" } }] };
    const handle = await open({ provider: scriptedModel({ turns: [transfer, "done", transfer, "must not transfer"] }),
      workspaceRoot: root, memory: false, maxSessionToolCalls: 1,
      handoffs: { specialists: [{ name: "reader", description: "Reads", instructions: "Read files." }] } });
    expect(await handle.run({ task: "Transfer.", sessionId: "handoff" })).toMatchObject({ status: "completed", handoffs: [{ to: "reader" }] });
    expect((await state(root, "handoff")).toolCalls).toBe(1);
    const stopped = await runEvents(handle, "handoff");
    expect(stopped.result).toMatchObject({ status: "budget_exhausted", handoffs: [], budget: { used: 1, limit: 1 } });
    expect(stopped.events.filter((event) => event.type === "handoff")).toEqual([]);
    expect((await state(root, "handoff")).toolCalls).toBe(1);
  });

  it("leaves a durable session continuable when a write is refused before execution", async () => {
    const root = await workspace();
    const handle = await open({ provider: scriptedModel({ turns: [inspect("read"), { toolCalls: [write("blocked")] }] }),
      workspaceRoot: root, memory: false, durableApprovals: true, approval: () => true, maxSessionToolCalls: 1 });
    const result = await handle.run({ task: "Read then write.", sessionId: "durable-cap" });
    expect(result).toMatchObject({ status: "budget_exhausted", budget: { committed: { execution: "idle" }, completedWrites: [], uncertainWrites: [] } });
    expect(result.budget?.continuation).toContain("can continue");
    await expect(readFile(path.join(root, "blocked.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await state(root, "durable-cap")).toolCalls).toBe(1);
    await handle.close();
    const raised = await open({ provider: scriptedModel({ turns: [{ toolCalls: [write("allowed")] }, "done"] }),
      workspaceRoot: root, memory: false, durableApprovals: true, approval: () => true, maxSessionToolCalls: 2 });
    expect((await raised.run({ task: "Write now.", sessionId: "durable-cap" })).status).toBe("completed");
    expect(await readFile(path.join(root, "allowed.txt"), "utf8")).toBe("allowed");
    expect((await state(root, "durable-cap")).toolCalls).toBe(2);
  });

  it("does not list a budget-blocked specialist tool as used", async () => {
    const root = await workspace();
    const handle = await open({ provider: scriptedModel({ turns: [
      { toolCalls: [{ id: "delegate", name: "omega_delegate", arguments: { agent: "reader", task: "Read files." } }] },
      { toolCalls: [{ id: "blocked", name: "file_read", arguments: { path: "missing.txt" } }] }
    ] }), workspaceRoot: root, memory: false, maxSessionToolCalls: 1,
    delegation: { subagents: [{ name: "reader", description: "Reads", instructions: "Read files." }] } });
    const result = await handle.run({ task: "Delegate.", sessionId: "blocked-child" });
    expect(result).toMatchObject({ status: "budget_exhausted", delegations: [{ status: "budget_exhausted", toolsUsed: [] }] });
    expect((await state(root, "blocked-child")).toolCalls).toBe(1);
  });

  it("accepts valid stored counters and refuses malformed ones without rewriting the session", async () => {
    const root = await workspace();
    const seed = await open({ provider: scriptedModel({ turns: ["seed"] }), workspaceRoot: root, memory: false });
    await seed.run({ task: "Seed.", sessionId: "invalid" });
    const stored = await state(root, "invalid");
    await expect(parse({ ...stored, toolCalls: 7 })).resolves.toMatchObject({ toolCalls: 7 });
    for (const toolCalls of [null, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      await expect(parse({ ...stored, toolCalls })).rejects.toThrow(/toolCalls/);
    }
    const corrupt = JSON.stringify({ ...stored, toolCalls: -1 });
    await writeFile(sessionPaths(root, "invalid").state, corrupt);
    const provider = scriptedModel({ turns: ["unused"] });
    const handle = await open({ provider, workspaceRoot: root, memory: false, maxSessionToolCalls: 1 });
    await expect(handle.run({ task: "Refuse.", sessionId: "invalid" })).rejects.toMatchObject({ code: "corrupt" });
    expect(provider.calls).toBe(0);
    expect(await readFile(sessionPaths(root, "invalid").state, "utf8")).toBe(corrupt);
  });
});
