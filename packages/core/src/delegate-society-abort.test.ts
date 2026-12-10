import { afterAll, describe, expect, it } from "vitest";
import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import { createMockDecompositionProvider } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolExecutionContext } from "./types.js";

// A model calls delegate_to_society; the run that owns the call is aborted while members are mid-model-call.
// The members must see the abort (their request.signal fires) and the tool must come back within 2 s.
describe("delegate_to_society under an aborted run", () => {
  it("stops hanging members when the tool call's context.signal aborts", async () => {
    let memberCalls = 0;
    let memberSawAbort = 0;
    const hangingWorker: ModelProvider = {
      id: "hanging-worker",
      supports: ["text"],
      async generate(request: ModelRequest) {
        memberCalls += 1;
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted === true) return resolve();
          request.signal?.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 20_000).unref();
        });
        if (request.signal?.aborted === true) memberSawAbort += 1;
        return { content: "late", toolCalls: [] } as never;
      }
    } as ModelProvider;
    const tool = createDelegateSocietyTool({
      workerProvider: hangingWorker,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        { id: "s1", objective: "research the problem", role: "researcher", dependsOn: [], successCriterion: "done" },
        { id: "s2", objective: "implement the solution", role: "implementer", dependsOn: [], successCriterion: "done" }
      ])
    });
    const controller = new AbortController();
    const ctx = { signal: controller.signal } as unknown as ToolExecutionContext;
    const running = tool.execute({ task: "build auth module" } as JsonObject, ctx);
    const deadline = Date.now() + 5_000;
    while (memberCalls === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(memberCalls).toBeGreaterThan(0);
    const abortedAt = Date.now();
    controller.abort(new Error("operator stop"));
    const outcome = (await running) as Record<string, unknown>;
    expect(Date.now() - abortedAt).toBeLessThan(2_000);
    expect(memberSawAbort).toBeGreaterThan(0);
    expect(outcome["ok"]).toBe(false);
  }, 30_000);
});

// Every caller of runSocietyTree stops the calls still running once the society's result is final (SOC-S6-b R1, lead
// ruling 406 (2)). After a member's lane the member asks a peer to check its approach and waits 5 s in one opted-in in-lane review (15 s per subtask); a peer still answering then used to run on, and bill, after the tool returned. Every model call is scripted.
// A peer's own call carries this instruction (society-runtime.ts); a member's prompt can quote the peer's question.
const PEER_INSTRUCTION = "Respond to peer negotiation from";
const LANES = [
  { id: "s1", objective: "research the problem", role: "researcher", dependsOn: [], successCriterion: "done" },
  { id: "s2", objective: "implement the solution", role: "implementer", dependsOn: [], successCriterion: "done" }
];
const heldTimers = new Set<ReturnType<typeof setTimeout>>();
afterAll(() => { for (const timer of heldTimers) clearTimeout(timer); });

function promptOf(request: ModelRequest): string {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
}

/** Answers every call at once, except a peer's check-in, which answers `peerHoldMs` after it starts (0: at once) and
 *  rejects when aborted. Keeps the tokens it billed, and when each held call would answer. */
function scriptedWorker(peerHoldMs: number) {
  const calls: Array<{ readonly peer: boolean; readonly signal: AbortSignal | undefined; readonly answersAt: number; answered: boolean }> = [];
  let billedTokens = 0;
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  const answer = (call: (typeof calls)[number], content: string): ModelResponse => {
    call.answered = true;
    billedTokens += usage.totalTokens;
    return { content, usage };
  };
  const provider: ModelProvider = {
    id: "scripted-worker",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const call = { peer: promptOf(request).includes(PEER_INSTRUCTION), signal: request.signal, answersAt: Date.now() + peerHoldMs, answered: false };
      calls.push(call);
      if (!call.peer) return answer(call, "Lane done: the findings are listed.");
      if (peerHoldMs === 0) return answer(call, "Looks right.");
      return await new Promise<ModelResponse>((resolve, reject) => {
        const timer = setTimeout(() => { heldTimers.delete(timer); resolve(answer(call, "Looks right.")); }, peerHoldMs);
        heldTimers.add(timer);
        request.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          heldTimers.delete(timer);
          reject(request.signal?.reason instanceof Error ? request.signal.reason : new Error("aborted"));
        }, { once: true });
      });
    }
  };
  return { provider, calls, billedTokens: () => billedTokens };
}

function delegateTool(worker: ModelProvider) {
  return createDelegateSocietyTool({
    workerProvider: worker,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(LANES),
    defaultDepth: 0,
    maxPeerRounds: 1,
    termination: { perSubtaskMs: 15_000 }
  });
}

/** What a delegation that delivered returns, held peer or not. */
const DELIVERED = { ok: true, executionSucceeded: true, completedMemberCount: 2 };

describe("delegate_to_society stops the calls still running once its result is final", () => {
  it("a delegation whose calls all answer returns its result as before, and no call is stopped", async () => {
    const worker = scriptedWorker(0);
    const outcome = (await delegateTool(worker.provider).execute({ task: "build auth module" } as JsonObject, {} as ToolExecutionContext)) as Record<string, unknown>;
    expect(outcome).toMatchObject(DELIVERED);
    expect(String(outcome["summary"])).toMatch(/Outcome: succeeded\.$/u);
    expect(String(outcome["mergedArtifact"])).toContain("Lane done");
    expect(worker.calls.filter((call) => call.peer).length).toBeGreaterThan(0);
    expect(worker.calls.every((call) => call.answered)).toBe(true);
  }, 30_000);

  it("a peer call still running when the result is final is aborted with the tree's reason and bills nothing after it", async () => {
    // Held 8 s: each member waits 5 s for its opted-in review and moves on, so the result is final before a held call answers.
    const worker = scriptedWorker(8_000);
    const outcome = (await delegateTool(worker.provider).execute({ task: "build auth module" } as JsonObject, {} as ToolExecutionContext)) as Record<string, unknown>;
    // Read at the moment the tool returned: the calls still running then, and what was billed.
    const billedAtReturn = worker.billedTokens();
    const callsAtReturn = worker.calls.length;
    const running = worker.calls.filter((call) => !call.answered);
    expect(outcome).toMatchObject(DELIVERED);
    expect(String(outcome["summary"])).toMatch(/Outcome: succeeded\.$/u);
    expect(running.length).toBeGreaterThan(0);
    for (const call of running) {
      expect(call.peer).toBe(true);
      expect(call.signal?.aborted).toBe(true);
      expect((call.signal?.reason as Error | undefined)?.message).toMatch(/^Society tree finished/u);
    }
    // Past the moment every held call would have answered: none did, no call started, and nothing more was billed.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.max(...running.map((call) => call.answersAt)) - Date.now()) + 300));
    expect(running.filter((call) => call.answered)).toEqual([]);
    expect(worker.calls.length).toBe(callsAtReturn);
    expect(worker.billedTokens()).toBe(billedAtReturn);
  }, 30_000);
});
