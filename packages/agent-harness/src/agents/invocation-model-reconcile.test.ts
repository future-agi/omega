import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { sessionPaths } from "./session-store.js";
import type { CreateOmegaAgentOptions, OmegaAgentHandle, OmegaAgentReconcileInput } from "./types.js";

const roots: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function workspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-model-reconcile-")));
  roots.push(root); return root;
}
async function open(options: CreateOmegaAgentOptions) {
  const handle = await createOmegaAgent(options); handles.push(handle); return handle;
}
const selected = (task: string) => ({ task, model: "second", sessionId: "recovery" });

async function interruptedAlternate() {
  const first = functionModel({ id: "first", respond: () => "default answer" });
  const second = scriptedModel({ id: "second", turns: ["committed selected context",
    { toolCalls: [{ id: "write", name: "file_write", arguments: { path: "effect.txt", content: "written once" } }] },
    "selected continuation"] });
  const stop = new AbortController();
  // Structural options and operation inputs reach assertion-based REDs on the pre-feature BASE.
  const options = { provider: first, providers: [second], workspaceRoot: await workspace(),
    persistence: "local" as const, memory: false as const, durableApprovals: true,
    trace: { record(event: Parameters<NonNullable<CreateOmegaAgentOptions["trace"]>["record"]>[0]) {
      // Same deterministic cut as session.test.ts: the effect finished, its turn has not committed.
      if (event.kind === "tool.finished" && event.data.name === "file_write" && event.data.ok === true) stop.abort(new Error("operator stopped"));
    } } };
  const handle = await open(options);
  expect((await handle.run(selected("Remember this context"))).output).toBe("committed selected context");
  const suspended = await handle.run(selected("Write the effect"));
  expect(suspended.status).toBe("suspended");
  const resume = { sessionId: "recovery", model: second.id, signal: stop.signal,
    resume: { approvalId: suspended.pendingApproval!.approvalId, decisions: { write: true } } };
  const interrupted = await handle.run(resume);
  expect(interrupted).toMatchObject({ status: "canceled", session: { execution: "interrupted", durable: true } });
  expect(await readFile(path.join(handle.workspaceRoot, "effect.txt"), "utf8")).toBe("written once");
  const labels = interrupted.session?.uncommittedTools ?? [];
  expect(labels).toHaveLength(1); expect(labels[0]).toMatch(/^file_write /);
  const outcomes = Object.fromEntries(labels.map((label) => [label, "applied" as const]));
  const input = { sessionId: "recovery", model: second.id, outcomes };
  const paths = sessionPaths(handle.workspaceRoot, input.sessionId);
  const before = await readFile(paths.state, "utf8");
  expect(first.calls).toBe(0); expect(second.calls).toBe(2);
  return { first, second, handle, options, input, paths, before };
}

describe("Omega Agents per-operation reconciliation model", () => {
  it("reconciles an interrupted second-provider session without a model selector and continues with an explicit selection", async () => {
    const { first, second, handle, input, paths, before } = await interruptedAlternate();
    // Reconciliation never dispatches a model; only non-model compatibility is relevant.
    await expect(handle.reconcile({ sessionId: input.sessionId, outcomes: input.outcomes }))
      .resolves.toMatchObject({ sessionId: input.sessionId, execution: "idle", outcomes: input.outcomes });
    const prior = JSON.parse(before);
    const after = JSON.parse(await readFile(paths.state, "utf8"));
    expect(after).toMatchObject({ config: prior.config, fingerprint: prior.fingerprint, workspace: prior.workspace,
      history: prior.history, execution: { state: "idle" }, lastRun: { status: "reconciled" } });
    expect(first.calls).toBe(0); expect(second.calls).toBe(2);
    await expect(readFile(paths.journal)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(paths.decision)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await handle.run(selected("Continue after inspection"))).toMatchObject({ status: "completed", output: "selected continuation",
      toolCalls: 0, session: { execution: "idle", restoredMessages: 2 } });
    expect(second.calls).toBe(3);
    expect(second.requests.every((request) => request.agent.model === second.id)).toBe(true);
    expect(await readFile(path.join(handle.workspaceRoot, "effect.txt"), "utf8")).toBe("written once");
    expect(handle.modelId).toBe(first.id);
    expect((await handle.run("Use the default conversation")).output).toBe("default answer");
    expect(first.calls).toBe(1); expect(second.calls).toBe(3);
  });

  it("rejects an unknown reconciliation model before creating session files or calling providers", async () => {
    const first = functionModel({ id: "first", respond: () => "unused" });
    const second = scriptedModel({ id: "second", turns: ["unused"] });
    const options = { provider: first, providers: [second], workspaceRoot: await workspace(), memory: false as const, durableApprovals: true };
    const handle = await open(options);
    const input = { sessionId: "absent", outcomes: {}, model: "missing" };
    await expect(handle.reconcile(input)).rejects.toMatchObject({ name: "OmegaModelSelectionError", code: "model_unknown", model: "missing" });
    expect(await readdir(handle.workspaceRoot)).toEqual([]);
    expect(first.calls).toBe(0); expect(second.calls).toBe(0);
  });

  it("rejects malformed reconciliation models before creating session files", async () => {
    const first = functionModel({ id: "first", respond: () => "unused" });
    const handle = await open({ provider: first, workspaceRoot: await workspace(), memory: false, durableApprovals: true });
    for (const model of [null, 42, false, "", " \t\n", [], {}]) {
      const input = { sessionId: "absent", outcomes: {}, model } as unknown as OmegaAgentReconcileInput;
      await expect(handle.reconcile(input)).rejects.toThrow("model must be a non-empty string");
    }
    expect(await readdir(handle.workspaceRoot)).toEqual([]); expect(first.calls).toBe(0);
  });

  it("keeps configuration and workspace identity checks when selecting the reconciliation model", async () => {
    const { first, second, handle, options, input, paths, before } = await interruptedAlternate();
    const differentlyConfigured = await open({ ...options, maxTodoItems: 21 });
    await expect(differentlyConfigured.reconcile(input)).rejects.toMatchObject({ code: "mismatch" });
    expect(await readFile(paths.state, "utf8")).toBe(before);
    const stored = JSON.parse(before);
    const foreign = JSON.stringify({ ...stored, workspace: { ...stored.workspace, root: await workspace() } });
    await writeFile(paths.state, foreign);
    await expect(handle.reconcile(input)).rejects.toMatchObject({ code: "mismatch" });
    expect(await readFile(paths.state, "utf8")).toBe(foreign);
    await writeFile(paths.state, before);
    await expect(handle.reconcile(input)).resolves.toMatchObject({ execution: "idle" });
    expect(first.calls).toBe(0); expect(second.calls).toBe(2);
  });
});
