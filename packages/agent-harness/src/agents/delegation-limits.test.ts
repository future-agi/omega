import { readdir } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { ModelResponse } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import { OmegaAgentSessionError } from "./session-errors.js";
import type { OmegaAgentEvent } from "./types.js";
import { agentId, call, cleanup, toolText, within, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const MAIN = "omega-agents-application";
const worker = { name: "worker", description: "Lists files", instructions: "List files until done." };

describe("Omega Agents Phase 3 shared budget, cancellation and depth", () => {
  it("one model-call budget covers the parent and its specialist; a specialist that spends it stops the run", async () => {
    const root = await workspace(dirs);
    const calls = { main: 0, worker: 0 };
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) === MAIN) { calls.main++; return { toolCalls: [call(`d${calls.main}`, "omega_delegate", { agent: "worker", task: "List forever." })] }; }
      calls.worker++; return { toolCalls: [call(`l${calls.worker}`, "file_list", { path: "." })] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxModelCalls: 6, maxToolCalls: 100, delegation: { subagents: [worker] } });
    const result = await handle.run("Delegate.");
    expect(result.status).toBe("budget_exhausted");
    expect(result.budget).toMatchObject({ dimension: "model_calls", limit: 6 });
    expect(provider.calls).toBe(6); expect(calls).toEqual({ main: 1, worker: 5 });
    expect(result.modelCalls).toBe(6);
    expect(result.delegations?.[0]).toMatchObject({ agent: "worker", status: "budget_exhausted" });
    await handle.close();
  });

  it("one tool-call budget covers the parent and its specialist", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (request, { call: n }) => {
      if (agentId(request) === MAIN) return n === 1 ? { toolCalls: [call("d", "omega_delegate", { agent: "worker", task: "List." })] } : "parent continued";
      return { toolCalls: [call(`a${n}`, "file_list", { path: "." }), call(`b${n}`, "file_list", { path: "data" })] };
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxToolCalls: 4, delegation: { subagents: [worker] } });
    const result = await handle.run("Delegate.");
    expect(result.status).toBe("budget_exhausted");
    expect(result.budget).toMatchObject({ dimension: "tool_calls", limit: 4, used: 5 });
    // 1 delegate + 2 lists executed; the next plan of 2 would pass 4 and was refused before it ran.
    expect(result.toolCalls).toBe(5);
    expect(provider.requests.filter((r) => agentId(r) === MAIN)).toHaveLength(1);
    await handle.close();
  });

  it("the run deadline bounds a specialist that never answers", async () => {
    const root = await workspace(dirs);
    let childSignal: AbortSignal | undefined;
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) === MAIN) return { toolCalls: [call("d", "omega_delegate", { agent: "worker", task: "Hang." })] };
      childSignal = request.signal; return new Promise<ModelResponse>(() => undefined);
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxDurationMs: 400, delegation: { subagents: [worker] } });
    const result = await within(handle.run("Delegate."), 5_000, "deadline");
    expect(result.status).toBe("timed_out"); expect(result.budget?.dimension).toBe("time");
    expect(childSignal?.aborted).toBe(true);
    await handle.close();
  });

  it.each(["abort", "close", "stream-return"] as const)("canceling the parent (%s) stops running specialists promptly", async (mode) => {
    const root = await workspace(dirs);
    const childSignals: AbortSignal[] = []; let entered!: () => void;
    const bothIn = new Promise<void>((resolve) => { entered = resolve; });
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) === MAIN) return { toolCalls: [call("a", "omega_delegate", { agent: "worker", task: "Hang A." }), call("b", "omega_delegate", { agent: "other", task: "Hang B." })] };
      childSignals.push(request.signal!); if (childSignals.length === 2) entered();
      return new Promise<ModelResponse>(() => undefined);
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxDurationMs: 60_000,
      delegation: { subagents: [worker, { ...worker, name: "other" }] } });
    const stop = new AbortController();
    const events: OmegaAgentEvent[] = [];
    const iterator = handle.stream({ task: "Delegate twice.", signal: stop.signal })[Symbol.asyncIterator]();
    const pump = (async () => { for (;;) { const next = await iterator.next(); if (next.done) return; events.push(next.value); } })();
    await within(bothIn, 5_000, "both specialists starting");
    const callsAtCancel = provider.calls;
    const startedAt = Date.now();
    if (mode === "abort") stop.abort(new Error("stop"));
    if (mode === "close") await within(handle.close(), 3_000, "close");
    if (mode === "stream-return") await within(iterator.return!(), 3_000, "stream return");
    await within(pump, 3_000, "stream");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(childSignals.every((signal) => signal.aborted)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(provider.calls).toBe(callsAtCancel);
    if (mode !== "stream-return") {
      const finish = events.at(-1); expect(finish?.type).toBe("finish");
      if (finish?.type === "finish") {
        expect(finish.result.status).toBe("canceled");
        expect(finish.result.delegations?.map((d) => d.status).sort()).toEqual(["canceled", "canceled"]);
      }
    }
    expect(await readdir(root)).not.toContain("pwned.txt");
    await within(handle.close(), 3_000, "final close");
  });

  it("bounds delegation depth and count", async () => {
    const root = await workspace(dirs);
    const seen: string[] = [];
    const provider = functionModel({ respond: (request) => {
      const id = agentId(request); const done = request.messages.some((m) => m.role === "tool");
      if (done) { seen.push(`${id}:${request.messages.filter((m) => m.role === "tool").map((m) => typeof m.content === "string" ? m.content.slice(0, 120) : "").join("|")}`); return `${id} done`; }
      if (id === MAIN) return { toolCalls: [call("m1", "omega_delegate", { agent: "lead", task: "Lead it." }), call("m2", "omega_delegate", { agent: "lead", task: "Again." })] };
      if (id === "lead") return { toolCalls: [call("l1", "omega_delegate", { agent: "helper", task: "Help." })] };
      return { toolCalls: [call("h1", "omega_delegate", { agent: "helper", task: "Too deep." })] };
    } });
    // maxConcurrent 1 with nesting: a lead waiting on its helper must not deadlock on its own slot.
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, delegation: { maxDepth: 2, maxDelegations: 3, maxConcurrent: 1, subagents: [
      { name: "lead", description: "Leads", instructions: "Lead.", tools: ["file_read", "omega_delegate"] },
      { name: "helper", description: "Helps", instructions: "Help.", tools: ["file_read", "omega_delegate"] }] } });
    const result = await within(handle.run("Go."), 10_000, "nested delegation");
    expect(result.status).toBe("completed");
    // m1 and m2 count first (3 allowed); the first lead's helper is the third; the second lead's call is refused.
    expect(result.delegations?.map((d) => `${d.agent}@${d.depth}:${d.status}`)).toEqual(["helper@2:completed", "lead@1:completed", "lead@1:completed"]);
    expect(seen.find((s) => s.startsWith("helper:"))).toMatch(/depth limit \(2\) reached/);
    expect(seen.filter((s) => s.startsWith("lead:")).some((s) => /limit \(3\) reached for this run/.test(s))).toBe(true);
    await handle.close();
  });

  it("a specialist's write that the parent never committed marks the named session interrupted", async () => {
    const root = await workspace(dirs);
    let entered!: () => void; const holding = new Promise<void>((resolve) => { entered = resolve; });
    const provider = functionModel({ respond: (request) => {
      if (agentId(request) === MAIN) return { toolCalls: [call("d", "omega_delegate", { agent: "writer", task: "Write then wait." })] };
      if (!request.messages.some((m) => m.role === "tool")) return { toolCalls: [call("w", "file_write", { path: "child-note.txt", content: "written by the specialist" })] };
      entered(); return new Promise<ModelResponse>(() => undefined);
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, maxDurationMs: 60_000,
      delegation: { subagents: [{ name: "writer", description: "Writes", instructions: "Write.", tools: ["file_read", "file_write"] }] } });
    const stop = new AbortController();
    const running = handle.run({ task: "Delegate a write.", sessionId: "p3-interrupt", signal: stop.signal });
    await within(holding, 10_000, "specialist write");
    stop.abort(new Error("stop"));
    const result = await within(running, 3_000, "cancel");
    expect(result.status).toBe("canceled");
    expect(result.session?.execution).toBe("interrupted");
    expect(result.session?.uncommittedTools.some((label) => /^file_write:writer\/d1-[0-9a-f]{8}\/w$/.test(label))).toBe(true);
    await expect(handle.run({ task: "Continue.", sessionId: "p3-interrupt" })).rejects.toBeInstanceOf(OmegaAgentSessionError);
    await handle.close();
  });

  it("a named session records the delegation battery and refuses to continue without it", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (request) => agentId(request) === MAIN && !request.messages.some((m) => m.role === "tool")
      ? { toolCalls: [call("d", "omega_delegate", { agent: "worker", task: "Read data/east.csv." })] }
      : agentId(request) === MAIN ? `parent saw: ${toolText(request, "d").slice(0, 40)}` : "worker answer" });
    const withDelegation = await createOmegaAgent({ provider, workspaceRoot: root, delegation: { subagents: [worker] } });
    const first = await withDelegation.run({ task: "Delegate.", sessionId: "p3" });
    expect(first.status).toBe("completed"); expect(first.session?.durable).toBe(true);
    await withDelegation.close();
    const without = await createOmegaAgent({ provider, workspaceRoot: root });
    await expect(without.run({ task: "Continue.", sessionId: "p3" })).rejects.toBeInstanceOf(OmegaAgentSessionError);
    await without.close();
    const renamed = await createOmegaAgent({ provider, workspaceRoot: root, delegation: { subagents: [{ ...worker, name: "other" }] } });
    await expect(renamed.run({ task: "Continue.", sessionId: "p3" })).rejects.toBeInstanceOf(OmegaAgentSessionError);
    await renamed.close();
    // Depth, concurrency and counts are run policy: changing them continues the same session.
    const again = await createOmegaAgent({ provider, workspaceRoot: root, delegation: { subagents: [worker], maxConcurrent: 1, maxDelegations: 3 } });
    expect((await again.run({ task: "Continue.", sessionId: "p3" })).session?.restoredMessages).toBeGreaterThan(0);
    await again.close();
  });
});
