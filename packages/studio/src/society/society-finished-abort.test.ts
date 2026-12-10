/**
 * Studio's society entry stops the calls still running once the society tree's result is final (SOC-S6-b R1, lead
 * ruling 421 (2)).
 *
 * `StudioSocietyWatch.run` (watch.ts) is the society entry kind's runSociety: it runs core's runSocietyTree, which
 * aborts its run signal when its result is final. A peer checks each member's work, in one round (`maxPeerRounds: 1`,
 * set here, not left to the runtime's default). The member waits a bounded time for the peer's reply, then moves on:
 * perSubtaskMs / 30, at least 1 s, when the check follows the subtask; a third of the lane's review time, at least
 * 5 s, when the check is a review round inside the lane. A peer still answering then used to run on, and bill, after
 * the watch had sent its `end` frame and returned. Every model call is scripted; nothing is sent anywhere.
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  createCapabilityScorerProvider, createMockDecompositionProvider,
  type Charter, type ModelProvider, type ModelRequest, type ModelResponse, type SocietyTreeResult
} from "@omega/core";
import type { StudioSocietyFrame } from "@omega/studio-protocol";
import { studioSocietyResult } from "./kind.js";
import { StudioSocietyWatch } from "./watch.js";

const GOAL = "Inspect the evidence";
const ANSWER = "Evidence inspected.";
const RUN_ID = "studio-finished-abort";
const ROOT_NODE = "inspect-root";
const CANDIDATES = [
  { id: "a", name: "A", capabilities: "research explore" },
  { id: "b", name: "B", capabilities: "implement" },
  { id: "c", name: "C", capabilities: "review" }
];
const CHARTER: Charter = { goal: GOAL, successCriteria: ["inspected"], budget: { steps: 4, depthRemaining: 0 }, authorityScope: ["inspect"] };
/** The instruction of the peer's own call (core society-runtime.ts). A member's prompt can quote the peer's question
 *  from the room, so the question alone does not tell a peer's call from a member's. */
const PEER_INSTRUCTION = "Respond to peer negotiation from";
/** How long (ii)'s peer takes to answer: past either wait above (1 s and 5 s here). */
const PEER_HOLD_MS = 8_000;

const heldTimers = new Set<ReturnType<typeof setTimeout>>();
afterAll(() => { for (const timer of heldTimers) clearTimeout(timer); });

function promptOf(request: ModelRequest): string {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
}

/** Answers every call at once, except a peer's check-in, which answers `peerHoldMs` after it starts (0: at once) and
 *  rejects when aborted. Keeps the usage of every call it answered, and when each held call would answer. */
function scriptedWorker(peerHoldMs: number) {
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
    id: "scripted-worker",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const call = { peer: promptOf(request).includes(PEER_INSTRUCTION), signal: request.signal, answersAt: Date.now() + peerHoldMs, answered: false };
      calls.push(call);
      if (!call.peer) return answer(call, ANSWER);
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
  return { provider, calls, billed: () => ({ ...billed }) };
}

/** Runs the society the way the entry kind does (kind.ts): a watch with the Studio run's signal, called as the
 *  entry's runSociety. Collects every frame the watch sends. */
async function watchedRun(worker: ModelProvider) {
  const frames: StudioSocietyFrame[] = [];
  const studioRun = new AbortController();
  const watch = new StudioSocietyWatch({ prefix: "unit", signal: studioRun.signal, emit: (frame) => frames.push(frame) });
  const result = await watch.run(CHARTER, CANDIDATES, { quorum: 1, societyId: ROOT_NODE }, {
    runId: RUN_ID,
    runtimeOptions: {
      decompositionProvider: createMockDecompositionProvider([
        { id: "inspect", objective: "Inspect evidence", role: "explore", dependsOn: [], successCriterion: "inspected" }
      ]),
      workerProvider: worker,
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 1,
      // The member's wait for its check-in: 1 s after the subtask (perSubtaskMs / 30 is 500 ms, raised to 1 s), or 5 s
      // in a review round (a third of the 13.5 s of review time is 4.5 s, raised to 5 s; a round needs 10 s or more).
      termination: { perSubtaskMs: 15_000 }
    }
  });
  return { frames, result, watch, studioSignal: studioRun.signal };
}

/** What a society that delivered gives Studio, held peer or not: the society step's output, the root's result, and
 *  the watch's `start` and `end` frames. */
function delivered(result: SocietyTreeResult, frames: readonly StudioSocietyFrame[], society: string | undefined) {
  const output = studioSocietyResult(result, society);
  return {
    output: { ...output, events: output.events > 0 },
    root: { succeeded: result.rootResult.succeeded, reason: result.rootResult.terminationReason, mergedArtifact: result.rootResult.mergedArtifact,
      status: result.rootResult.runResult.status, terminatedBy: result.rootResult.runResult.terminatedBy ?? null },
    start: frames[0],
    end: frames.at(-1)
  };
}

/**
 * The root's merged artifact: the artifacts of its done lanes, joined with `---` (SocietyRunResult.mergedArtifact),
 * and every lane here answers ANSWER. The runtime chooses the lanes: one that rejects a one-lane plan
 * (`plan-too-small`) runs its two fallback lanes instead of the stub's `inspect` lane. So the count comes from the lanes
 * the run reports, each of which must be done.
 */
function mergedOf(result: SocietyTreeResult): string {
  const lanes = result.rootResult.runResult.subtaskExecution ?? [];
  expect(lanes.length).toBeGreaterThan(0);
  expect(lanes.map((lane) => lane.state)).toEqual(lanes.map(() => "done"));
  return lanes.map(() => ANSWER).join("\n---\n");
}

/** What Studio gets from a society that delivered `mergedArtifact`, held peer or not. */
function deliveredAs(mergedArtifact: string) {
  return {
    output: { protocol: "studio-society/1", society: "unit:1", runId: RUN_ID, rootNodeId: ROOT_NODE, succeeded: true, reason: "succeeded",
      mergedArtifact, events: true, metrics: { totalNodes: 1, maxDepthReached: 0, totalEscalations: 0 } },
    root: { succeeded: true, reason: "succeeded", mergedArtifact, status: "completed", terminatedBy: null },
    start: { protocol: "studio-society/1", society: "unit:1", frame: 1, after: -1, type: "start", goal: GOAL, rootNodeId: ROOT_NODE,
      candidates: CANDIDATES.map(({ id, name }) => ({ id, name })) },
    end: expect.objectContaining({ type: "end", succeeded: true, reason: "succeeded" })
  };
}

describe("Studio's society entry stops the calls still running once the society tree's result is final", () => {
  it("a society whose calls all answer returns its result as before, and no call is stopped", async () => {
    const worker = scriptedWorker(0);
    const { frames, result, watch, studioSignal } = await watchedRun(worker.provider);
    expect(delivered(result, frames, watch.seen(result))).toEqual(deliveredAs(mergedOf(result)));
    expect(frames.at(-1)).toMatchObject({ type: "end", events: result.events.length });
    expect(frames.filter((frame) => frame.type === "start" || frame.type === "end").map((frame) => frame.type)).toEqual(["start", "end"]);
    expect(worker.calls.filter((call) => call.peer).length).toBeGreaterThan(0);
    expect(worker.calls.every((call) => call.answered)).toBe(true);
    expect(studioSignal.aborted).toBe(false);
  }, 30_000);

  it("a peer call still running when the result is final is aborted with the tree's reason and adds no usage after it", async () => {
    // Held past the member's wait for its check-in, so the result is final before a held call answers.
    const worker = scriptedWorker(PEER_HOLD_MS);
    const { frames, result, watch, studioSignal } = await watchedRun(worker.provider);
    // Read at the moment the watch returned: the calls still running then, what was billed, and the frames sent.
    const billedAtReturn = worker.billed();
    const callsAtReturn = worker.calls.length;
    const framesAtReturn = frames.length;
    const running = worker.calls.filter((call) => !call.answered);
    expect(delivered(result, frames, watch.seen(result))).toEqual(deliveredAs(mergedOf(result)));
    expect(frames.at(-1)).toMatchObject({ type: "end", events: result.events.length });
    expect(running.length).toBeGreaterThan(0);
    for (const call of running) {
      expect(call.peer).toBe(true);
      expect(call.signal?.aborted).toBe(true);
      expect((call.signal?.reason as Error | undefined)?.message).toMatch(/^Society tree finished/u);
    }
    // The finish stops the tree's own calls, not the Studio run that called it.
    expect(studioSignal.aborted).toBe(false);
    // Past the moment every held call would have answered: none did, no call started, no usage was added, and the
    // watch sent nothing after its `end` frame.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.max(...running.map((call) => call.answersAt)) - Date.now()) + 300));
    expect(running.filter((call) => call.answered)).toEqual([]);
    expect(worker.calls.length).toBe(callsAtReturn);
    expect(worker.billed()).toEqual(billedAtReturn);
    expect(frames.length).toBe(framesAtReturn);
  }, 30_000);
});
