/**
 * omega chat's fixed society turn stops the calls still running once its answer is final (SOC-S6-b R1, lead ruling 406).
 *
 * The turn runs core's runSocietyTree, which aborts its run signal when its result is final. After a member's subtask
 * this fixture opts into a core peer review and waits 5 s under its 15 s per-subtask
 * limit; a peer still answering then used to run on, and bill, after the turn returned. Every model call is scripted.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { runSocietyChatTurn } from "./society-turn.js";

// Peer review is no longer a default CLI call. Opt into the supported core path at the
// dependency seam while preserving the real tree, providers, signals and finalization.
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return { ...actual, runSocietyTree: (...args: Parameters<typeof actual.runSocietyTree>) => {
      // Composition fixture: core peer review is opt-in now. Exercise the retained tree-finish
      // cancellation path with a real review, not a fabricated result or an obsolete default.
      const options = args[3];
      return actual.runSocietyTree(args[0], args[1], args[2], {
        ...options,
        runtimeOptions: { ...options?.runtimeOptions, maxPeerRounds: 1,
          termination: { ...options?.runtimeOptions?.termination, perSubtaskMs: 15_000 } }
      });
  } };
});

const GOAL = "Compare two rate limiters";
const ANSWER = "Use a token bucket for bursty clients and a sliding window log where exact per-minute limits matter.";
const ROSTER_PROMPT = "Propose the specialist roster";
const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
/** The instruction of the peer's own call (core society-runtime.ts). A member's prompt can quote the peer's question
 *  from the room, so the question alone does not tell a peer's call from a member's. */
const PEER_INSTRUCTION = "Respond to peer negotiation from";

const heldTimers = new Set<ReturnType<typeof setTimeout>>();
afterAll(() => { for (const timer of heldTimers) clearTimeout(timer); });

/** The integrated EMG-05 planner needs two independently owned subtasks, not the old array-only reply.
 * Keep both members active so these tests still exercise concurrent budget stops and peer cancellation. */
function plannerAnswer(prompt: string): string {
  const owners = [...prompt.matchAll(/- id=([^ |\n]+)/gu)].map((match) => match[1]!);
  return JSON.stringify({ mode: "society", rationale: "independent analysis and review", subtasks: [
    { id: "subtask-1", objective: "Analyse token bucket burst handling", role: "explore", owner: owners[0], dependsOn: [], successCriterion: ANSWER },
    { id: "subtask-2", objective: "Review sliding window boundary risks", role: "review", owner: owners[1], dependsOn: [], successCriterion: ANSWER }
  ] });
}

function promptOf(request: ModelRequest): string {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
}

/** Answers every call at once (the roster, a two-part plan, the members, the synthesis), except a peer's check-in,
 *  which answers `peerHoldMs` after it starts (0: at once) and rejects when aborted. Keeps the usage of every call it
 *  answered, and when each held call would answer. */
function scriptedModel(peerHoldMs: number) {
  const calls: Array<{ readonly peer: boolean; readonly signal: AbortSignal | undefined; readonly answersAt: number; answered: boolean }> = [];
  const billed = { inputTokens: 0, outputTokens: 0 };
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  const answer = (call: (typeof calls)[number], content: string): ModelResponse => {
    call.answered = true;
    billed.inputTokens += usage.inputTokens;
    billed.outputTokens += usage.outputTokens;
    return { content, usage };
  };
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = promptOf(request);
      const call = { peer: prompt.includes(PEER_INSTRUCTION), signal: request.signal, answersAt: Date.now() + peerHoldMs, answered: false };
      calls.push(call);
      if (prompt.includes("You are the planner for a society of agents")) return answer(call, plannerAnswer(prompt));
      if (prompt.includes(ROSTER_PROMPT)) return answer(call, "rate-analyst, limiter-critic");
      if (prompt.includes(DECOMPOSE_PROMPT)) return answer(call, JSON.stringify(["part 1 of the comparison", "part 2 of the comparison"]));
      if (!call.peer || peerHoldMs === 0) return answer(call, ANSWER);
      return await new Promise<ModelResponse>((resolve, reject) => {
        const timer = setTimeout(() => { heldTimers.delete(timer); resolve(answer(call, ANSWER)); }, peerHoldMs);
        heldTimers.add(timer);
        request.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          heldTimers.delete(timer);
          reject(request.signal?.reason instanceof Error ? request.signal.reason : new Error("aborted"));
        }, { once: true });
      });
    }
  };
  return { provider, calls, billed: () => ({ ...billed }) };
}

describe("omega chat's fixed society turn stops the calls still running once its answer is final", () => {
  it("a turn whose calls all answer returns its answer as before, and no call is stopped", async () => {
    const model = scriptedModel(0);
    const result = await runSocietyChatTurn({ text: GOAL, provider: model.provider, depth: 0, budget: { maxAgents: 2 } });
    expect(result.deliverable).toBeUndefined();
    expect(result.execution?.["outcome"]).toBe("returned");
    expect(result.text).toContain(ANSWER);
    expect(result.usage).toEqual(model.billed());
    expect(model.calls.filter((call) => call.peer).length).toBeGreaterThan(0);
    expect(model.calls.every((call) => call.answered)).toBe(true);
  }, 30_000);

  it("a peer call still running when the answer is final is aborted with the tree's reason and adds no usage after it", async () => {
    // Held 6 s: the opted-in review waits 5 s for each check-in and moves on, so its answer is final before a held call answers.
    const model = scriptedModel(6_000);
    const result = await runSocietyChatTurn({ text: GOAL, provider: model.provider, depth: 0, budget: { maxAgents: 2 } });
    // Read at the moment the turn returned: the calls still running then, and what was billed.
    const billedAtReturn = model.billed();
    const callsAtReturn = model.calls.length;
    const running = model.calls.filter((call) => !call.answered);
    expect(result.deliverable).toBeUndefined();
    expect(result.execution?.["outcome"]).toBe("returned");
    expect(result.text).toContain(ANSWER);
    expect(result.usage).toEqual(billedAtReturn);
    expect(running.length).toBeGreaterThan(0);
    for (const call of running) {
      expect(call.peer).toBe(true);
      expect(call.signal?.aborted).toBe(true);
      expect((call.signal?.reason as Error | undefined)?.message).toMatch(/^Society tree finished/u);
    }
    // Past the moment every held call would have answered: none did, no call started, and no usage was added.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.max(...running.map((call) => call.answersAt)) - Date.now()) + 300));
    expect(running.filter((call) => call.answered)).toEqual([]);
    expect(model.calls.length).toBe(callsAtReturn);
    expect(model.billed()).toEqual(billedAtReturn);
  }, 30_000);
});
