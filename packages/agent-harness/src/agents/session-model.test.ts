import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { configFingerprint, parseStoredSession } from "./session-schema.js";
import { sessionPaths } from "./session-store.js";
import type { CreateOmegaAgentOptions, OmegaAgentHandle } from "./types.js";

const roots: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function workspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-session-model-")));
  roots.push(root); return root;
}
async function open(options: Omit<CreateOmegaAgentOptions, "workspaceRoot"> & { workspaceRoot?: string }) {
  const handle = await createOmegaAgent({ memory: false, ...options, workspaceRoot: options.workspaceRoot ?? await workspace() });
  handles.push(handle); return handle;
}
// Optional structural access reaches a named assertion on BASE, not a missing export or type error.
function setter(handle: OmegaAgentHandle) {
  const set = (handle as OmegaAgentHandle & { setSessionModel?: (id: string, model: string | null) => Promise<void> }).setSessionModel;
  expect(set).toBeTypeOf("function");
  return (id: string, model: string | null) => set!.call(handle, id, model);
}
const raw = (handle: OmegaAgentHandle, id = "chat") => readFile(sessionPaths(handle.workspaceRoot, id).state, "utf8");
const state = async (handle: OmegaAgentHandle, id = "chat") => JSON.parse(await raw(handle, id));
const pair = () => ({ first: functionModel({ id: "first", respond: () => "first answer" }),
  second: functionModel({ id: "second", respond: () => "second answer" }) });
const task = (text = "Continue", id = "chat") => ({ task: text, sessionId: id });

describe("Omega Agents conversation model", () => {
  it("setSessionModel creates an idle conversation and the first run uses its model", async () => {
    const { first, second } = pair();
    const handle = await open({ provider: first, providers: [second] });
    await setter(handle)("chat", second.id);
    expect(await state(handle)).toMatchObject({ sessionModel: second.id, execution: { state: "idle" }, history: [] });
    expect(first.calls + second.calls).toBe(0);
    expect(await handle.run(task())).toMatchObject({ status: "completed", output: "second answer" });
    expect(second.requests[0]?.agent.model).toBe(second.id);
    expect(first.calls).toBe(0); expect(handle.modelId).toBe(first.id);
  });

  it("persists the conversation model across handles without changing compatibility identity", async () => {
    const { first, second } = pair();
    const handle = await open({ provider: first, providers: [second] });
    await handle.run(task("Seed"));
    const before = await state(handle);
    await setter(handle)("chat", second.id);
    expect(await state(handle)).toMatchObject({ config: before.config, fingerprint: before.fingerprint, history: before.history,
      modelCalls: before.modelCalls, revision: before.revision + 1 });
    await handle.close();
    const again = await open({ provider: first, providers: [second], workspaceRoot: handle.workspaceRoot });
    await expect(again.run(task())).resolves.toMatchObject({ status: "completed", output: "second answer", session: { restoredMessages: 2 } });
    expect(second.calls).toBe(1); expect(first.calls).toBe(1);
  });

  it("clearing the conversation model returns to the handle default", async () => {
    const { first, second } = pair();
    const handle = await open({ provider: first, providers: [second] });
    const set = setter(handle);
    await set("chat", second.id);
    expect((await handle.run(task())).output).toBe("second answer");
    await set("chat", null);
    expect((await state(handle)).sessionModel ?? null).toBeNull();
    expect((await handle.run(task())).output).toBe("first answer");
    expect(first.calls).toBe(1); expect(second.calls).toBe(1);
  });

  it("per-invocation selection overrides the session for run and stream without persisting the override", async () => {
    const { first, second } = pair();
    const third = scriptedModel({ id: "third", stream: true, turns: ["third run", "third stream"] });
    const handle = await open({ provider: first, providers: [second, third] });
    await setter(handle)("chat", second.id);
    expect((await handle.run({ ...task(), model: third.id })).output).toBe("third run");
    const events = [];
    for await (const event of handle.stream({ ...task(), model: third.id })) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "finish", result: { status: "completed", output: "third stream" } });
    expect((await state(handle)).sessionModel).toBe(second.id);
    expect((await handle.run(task())).output).toBe("second answer");
    expect(third.requests.every((request) => request.agent.model === third.id)).toBe(true);
    expect(first.calls).toBe(0); expect(second.calls).toBe(1);
  });

  it("rejects unknown models before creating or modifying session state", async () => {
    const { first, second } = pair();
    const handle = await open({ provider: first, providers: [second] });
    const set = setter(handle);
    await expect(set("absent", "missing")).rejects.toMatchObject({ code: "model_unknown", model: "missing" });
    expect(await readdir(handle.workspaceRoot)).toEqual([]);
    await set("chat", second.id);
    const before = await raw(handle);
    await expect(set("chat", "missing")).rejects.toMatchObject({ code: "model_unknown", model: "missing" });
    expect(await raw(handle)).toBe(before); expect(first.calls + second.calls).toBe(0);
  });

  it("rejects malformed selections and invalid session ids without creating state", async () => {
    const { first } = pair();
    const handle = await open({ provider: first });
    const set = setter(handle);
    for (const value of [undefined, 42, false, "", " \t\n", [], {}]) {
      await expect(set("chat", value as unknown as string)).rejects.toThrow(/model must be/);
    }
    await expect(set("../outside", first.id)).rejects.toMatchObject({ code: "invalid_id" });
    expect(await readdir(handle.workspaceRoot)).toEqual([]); expect(first.calls).toBe(0);
  });

  it("loads legacy state with no conversation model and changes only the model compatibility comparison", async () => {
    const { first, second } = pair();
    const handle = await open({ provider: first });
    await handle.run(task("Legacy history")); await handle.close();
    const legacy = await state(handle);
    delete legacy.sessionModel; delete legacy.invocationModel;
    await writeFile(sessionPaths(handle.workspaceRoot, "chat").state, JSON.stringify(legacy));
    const parsed = parseStoredSession(legacy, { maxMessages: 400, maxTodoItems: 20 }) as unknown as { sessionModel?: string | null };
    expect(parsed.sessionModel).toBeUndefined();
    const again = await open({ provider: second, workspaceRoot: handle.workspaceRoot });
    await expect(again.run(task())).resolves.toMatchObject({ status: "completed", output: "second answer", session: { restoredMessages: 2 } });
    expect(await state(again)).toMatchObject({ config: legacy.config, fingerprint: legacy.fingerprint });
    expect(configFingerprint(legacy.config)).toBe(legacy.fingerprint);
  });

  it("resumes on the original invocation model after changing the session model and reopening the handle", async () => {
    const { first, second } = pair();
    const third = scriptedModel({ id: "third", turns: [{ toolCalls: [{ id: "write", name: "file_write", arguments: { path: "note.txt", content: "ok" } }] }, "third resumed"] });
    const handle = await open({ provider: first, providers: [second, third], durableApprovals: true });
    const set = setter(handle);
    const suspended = await handle.run({ ...task("Write a note"), model: third.id });
    expect(suspended.status).toBe("suspended");
    const decision = await readFile(sessionPaths(handle.workspaceRoot, "chat").decision, "utf8");
    await set("chat", second.id);
    expect(await state(handle)).toMatchObject({ invocationModel: third.id, sessionModel: second.id, execution: { state: "suspended" } });
    expect(await readFile(sessionPaths(handle.workspaceRoot, "chat").decision, "utf8")).toBe(decision);
    await handle.close();
    const again = await open({ provider: first, providers: [second, third], workspaceRoot: handle.workspaceRoot, durableApprovals: true });
    // Even an explicit resume selector cannot replace a logical run's frozen choice.
    expect(await again.run({ sessionId: "chat", model: first.id,
      resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } }))
      .toMatchObject({ status: "completed", output: "third resumed" });
    expect(await readFile(path.join(handle.workspaceRoot, "note.txt"), "utf8")).toBe("ok");
    expect(third.calls).toBe(2); expect(first.calls + second.calls).toBe(0);
    expect((await again.run(task())).output).toBe("second answer");
  });

  it("legacy suspended state resumes with its original config model after the conversation changes", async () => {
    const { second } = pair();
    const first = scriptedModel({ id: "first", turns: [{ toolCalls: [{ id: "write", name: "file_write", arguments: { path: "legacy.txt", content: "ok" } }] }, "first resumed"] });
    const handle = await open({ provider: first, providers: [second], durableApprovals: true });
    const set = setter(handle);
    const suspended = await handle.run(task("Write legacy"));
    expect(suspended.status).toBe("suspended");
    const legacy = await state(handle);
    delete legacy.sessionModel; delete legacy.invocationModel;
    await writeFile(sessionPaths(handle.workspaceRoot, "chat").state, JSON.stringify(legacy));
    await set("chat", second.id); await handle.close();
    const again = await open({ provider: second, providers: [first], workspaceRoot: handle.workspaceRoot, durableApprovals: true });
    expect(await again.run({ sessionId: "chat", resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } }))
      .toMatchObject({ status: "completed", output: "first resumed" });
    expect(second.calls).toBe(0); expect(first.calls).toBe(2);
  });

  it("changing one conversation leaves other named and default sessions unaffected", async () => {
    const { first, second } = pair();
    const handle = await open({ provider: first, providers: [second] });
    await setter(handle)("chat", second.id);
    expect((await handle.run(task())).output).toBe("second answer");
    expect((await handle.run(task("Other", "other"))).output).toBe("first answer");
    expect((await handle.run("Default conversation")).output).toBe("first answer");
    expect((await state(handle, "other")).sessionModel).toBeUndefined();
    expect((await state(handle, handle.sessionId!)).sessionModel).toBeUndefined();
  });

  it("refuses a setter while another handle owns the running session without changing its bytes", async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = functionModel({ id: "first", respond: async () => { entered(); await gate; return "finished"; } });
    const second = functionModel({ id: "second", respond: () => "second answer" });
    const handle = await open({ provider: first, providers: [second] });
    const other = await open({ provider: first, providers: [second], workspaceRoot: handle.workspaceRoot });
    const set = setter(other);
    const running = handle.run(task());
    try {
      await started;
      const before = await raw(handle);
      await expect(set("chat", second.id)).rejects.toMatchObject({ code: "busy" });
      expect(await raw(handle)).toBe(before);
    } finally { release(); await running; }
    await set("chat", second.id);
    expect((await handle.run(task())).output).toBe("second answer");
  });

  it("retains non-model configuration and fingerprint-integrity checks for setters and runs", async () => {
    const { first, second } = pair();
    const handle = await open({ provider: first, providers: [second] });
    await setter(handle)("chat", second.id);
    const before = await raw(handle);
    const different = await open({ provider: second, workspaceRoot: handle.workspaceRoot, maxTodoItems: 21 });
    await expect(setter(different)("chat", null)).rejects.toMatchObject({ code: "mismatch" });
    await expect(different.run(task())).rejects.toMatchObject({ code: "mismatch" });
    expect(await raw(handle)).toBe(before);
    const corrupt = JSON.parse(before); corrupt.config.modelId = "tampered";
    await writeFile(sessionPaths(handle.workspaceRoot, "chat").state, JSON.stringify(corrupt));
    await expect(setter(handle)("chat", null)).rejects.toMatchObject({ code: "corrupt" });
    expect(await raw(handle)).toBe(JSON.stringify(corrupt));
    expect(first.calls + second.calls).toBe(0);
  });

  it("rejects an unavailable stored choice before a running marker or provider call instead of falling back", async () => {
    const { first, second } = pair();
    const handle = await open({ provider: first, providers: [second] });
    await setter(handle)("chat", second.id); await handle.close();
    const before = await raw(handle);
    const again = await open({ provider: first, workspaceRoot: handle.workspaceRoot });
    await expect(again.run(task())).rejects.toMatchObject({ code: "model_unknown", model: second.id });
    expect(await raw(handle)).toBe(before); expect(first.calls + second.calls).toBe(0);
  });

  it("rejects setting a session model on ephemeral or closed handles", async () => {
    const { first } = pair();
    const ephemeral = await open({ provider: first, persistence: "ephemeral" });
    await expect(setter(ephemeral)("chat", first.id)).rejects.toThrow(/ephemeral/);
    const handle = await open({ provider: first });
    await handle.close();
    await expect(setter(handle)("chat", first.id)).rejects.toThrow(/closed/);
    expect(await readdir(ephemeral.workspaceRoot)).toEqual([]);
    expect(await readdir(handle.workspaceRoot)).toEqual([]);
  });
});
