// Tool approvals over a run store whose reads settle on a later tick (fixtures/delayed-run-store.ts), as a store over a
// network database will. A tool call's ask reads the run before it records the call: whatever happens to the attempt
// while it reads (its abort, its end) must find the call as if the ask were one step. Withdrawing orphans reads each
// run too: a call asked again meanwhile must keep its row.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { delayedRunIndex, type DelayedRunStoreHook } from "../../fixtures/delayed-run-store.js";
import { setupInterruptSchema } from "../interrupts/interrupt-store.js";
import { StudioInterrupts } from "../interrupts/interrupts.js";
import { registerLiveStudioServer } from "../runs/interrupted-recovery.js";
import type { StudioRunOwner } from "../runs/run-index.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioToolAsk } from "./attempt-scope.js";
import { StudioToolApprovals } from "./registry.js";
import { watchStopWhileToolWaits } from "./shutdown.js";

const AT = "2026-11-18T00:00:00.000Z";
const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const ask: StudioToolAsk = {
  approvalId: "approval-1", toolName: "write_file", callId: "call-1", arguments: { file: "a.txt" }, reason: "destructive",
  risk: "high", tag: null, inputSchema: null, nodeId: "agent"
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(options: { readonly live?: boolean; readonly before?: DelayedRunStoreHook } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-tool-approvals-windows-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(async () => { devStore.close(); await rm(dir, { recursive: true, force: true }); });
  setupInterruptSchema(devStore.sqlite);
  const server = `windows-${options.live === false ? "gone" : "live"}-${process.pid}`;
  if (options.live !== false) cleanups.push(registerLiveStudioServer(server));
  const owner: StudioRunOwner = { pid: process.pid, server, attempt: "attempt-1" };
  devStore.index.start({
    id: "run-1", workflowId: "flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: "run-1", createdAt: AT, startedAt: AT,
    workflow, input: { input: {} }, steps: [], checkpoints: []
  }, owner);
  const index = delayedRunIndex(devStore.runStore.index, options.before);
  const clock = () => new Date(AT);
  const interrupts = new StudioInterrupts({
    db: devStore.sqlite, runs: devStore.runs, index, clock, link: () => ({ threadId: null, entryId: null })
  });
  const approvals = new StudioToolApprovals(interrupts, index, clock);
  const source = { runId: "run-1", workflowId: "flow", attempt: owner.attempt };
  const pending = () => interrupts.store.list(["pending"]).filter((row) => row.kind === "tool");
  return { devStore, interrupts, approvals, source, pending };
}

/** Lets every queued tick and microtask run (the delayed store settles after a setImmediate). */
const settle = async () => { for (let turn = 0; turn < 10; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); }); };

describe("tool approvals while the run store read is still on its way", () => {
  it("an attempt that ends while its call is being asked leaves no pending row and no dead waiter", async () => {
    const { approvals, source, pending } = await setup();
    const answer = approvals.ask(source, ask);
    const outcome = answer.then(() => "answered", (error: unknown) => error);
    approvals.ended(source.attempt);
    await settle();
    expect(pending()).toEqual([]);
    expect(approvals.waitingFor(source.attempt)).toBe(false);
    const settled = await Promise.race([outcome, new Promise((resolve) => { setTimeout(() => resolve("still waiting"), 200); })]);
    expect(settled).toMatchObject({ code: "invalid_run", status: 409 });
  });

  it("a stop that aborts the attempt while its call is being asked finds the call waiting, so the run is interrupted", async () => {
    const { approvals, source, pending } = await setup();
    const controller = new AbortController();
    const stoppedWhileToolWaited = watchStopWhileToolWaits(controller.signal, () => true, () => approvals.waitingFor(source.attempt));
    const answer = approvals.ask({ ...source, signal: controller.signal }, ask);
    void answer.catch(() => undefined);
    controller.abort();
    expect(stoppedWhileToolWaited()).toBe(true);
    await settle();
    // The attempt then ends, as an aborted attempt does: nothing it asked stays pending.
    approvals.ended(source.attempt);
    await settle();
    expect(pending()).toEqual([]);
    await expect(answer).rejects.toMatchObject({ code: "invalid_run" });
  });

  it("CONTROL: a call asked with nothing in between still waits for its decision, with one pending row", async () => {
    const { approvals, source, pending } = await setup();
    const answer = approvals.ask(source, ask);
    await settle();
    expect(pending()).toHaveLength(1);
    expect(approvals.waitingFor(source.attempt)).toBe(true);
    expect(approvals.answer(pending()[0]!.id, { approved: true })).toBe(true);
    await expect(answer).resolves.toEqual({ approved: true });
  });

  it("withdrawing orphans keeps the row of a call that was asked again while it read the run", async () => {
    let reAsk: (() => Promise<void>) | undefined;
    const { approvals, interrupts, source, pending } = await setup({
      live: false,
      before: async (method) => { if (method === "get" && reAsk !== undefined) { const run = reAsk; reAsk = undefined; await run(); } }
    });
    // A pending row nobody waits on, of a run whose owner is gone: an orphan, until the call asks again.
    const { id } = interrupts.store.upsert({
      runId: "run-1", workflowId: "flow", kind: "tool", nodeId: "agent", label: ask.toolName, key: ask.callId, checkpointId: "",
      reason: ask.reason, input: ask.arguments, answerSchema: null, breakpoint: null,
      tool: { toolName: ask.toolName, callId: ask.callId, inputSchema: null, tag: null, risk: "high" }, expiresAt: null, since: AT
    }, AT);
    let asked: Promise<unknown> | undefined;
    reAsk = async () => {
      asked = approvals.ask(source, ask).catch(() => undefined);
      for (let turn = 0; turn < 50 && !approvals.waiting(id); turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
    };
    await approvals.withdrawOrphans();
    expect(approvals.waiting(id)).toBe(true);
    expect(pending().map((row) => row.id)).toEqual([id]);
    approvals.ended(source.attempt);
    await asked;
  });
});
