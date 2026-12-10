/**
 * Bounds on `maxPeerRounds` above 1. The peer review rounds inside a subtask stop before the subtask's
 * time (capped by the run's `termination.maxWallClockMs`) runs out, keeping the draft, and when the run is
 * aborted, and a round never starts while the previous round's peer is still answering. No model runs:
 * members are a scripted executor or a scripted ModelProvider.
 */

import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider } from "./types.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
];

const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
];

// Two lanes, the second after the first, so a run that stops on its wall clock stops at the second.
const PLAN = [
  { id: "answer", objective: "What is six times seven?", role: "explore", dependsOn: [], successCriterion: "one number" },
  { id: "check", objective: "Check the number", role: "review", dependsOn: ["answer"], successCriterion: "checked" },
];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A provider that answers subtasks at once and peer questions after `peerDelayMs`, counting them. */
function scriptedProvider(peerDelayMs: number, counter: { peerCalls: number }): ModelProvider {
  return {
    id: "scripted-peers",
    supports: ["text"] as const,
    async generate(request) {
      const text = request.messages
        .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
        .join("\n");
      if (text.includes("validate my approach")) {
        counter.peerCalls += 1;
        await sleep(peerDelayMs);
        return { content: "looks fine" };
      }
      return { content: "42" };
    },
  };
}

function base(overrides: Partial<SocietyRuntimeOptions>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    ...overrides,
  };
}

describe("maxPeerRounds bounds", () => {
  it("stops the peer rounds before termination.maxWallClockMs, and the review never costs a lane its draft", async () => {
    const counter = { peerCalls: 0 };
    const started = Date.now();
    const result = await runSociety("Answer", CANDIDATES, { societyId: "peer-wall" }, base({
      workerProvider: scriptedProvider(20, counter),
      maxPeerRounds: 200,
      // A round starts only with twice its wait (5 s at least) left: about half a second of rounds fits here.
      termination: { maxWallClockMs: 12_500, maxMessages: 1_000_000 },
    }));
    // 200 rounds at 20 ms a reply would take 4 s for the first subtask alone.
    expect(counter.peerCalls).toBeGreaterThan(0);
    expect(counter.peerCalls).toBeLessThan(100);
    expect(Date.now() - started).toBeLessThan(3_000);
    // The rounds stopped inside the lane's time: the lane settled with its (revised) answer, not a timeout.
    expect(result.subtaskExecution?.find((lane) => lane.subtaskId === "answer")?.state).toBe("done");
    // No lane was cut by its deadline (a cut lane is failed); one not started for lack of time stays pending.
    expect((result.subtaskExecution ?? []).filter((lane) => lane.state === "failed")).toEqual([]);
  });

  it("stops the peer rounds when the run is aborted, also when no model answers the peers", async () => {
    const controller = new AbortController();
    let abortedAt = 0;
    const started = Date.now();
    const run = runSociety("Answer", CANDIDATES, { societyId: "peer-abort" }, base({
      // No workerProvider: every peer reply is a placeholder, so a round never waits on a timer.
      workerExecutor: async ({ subtaskId }) => {
        if (subtaskId === "answer") {
          setTimeout(() => {
            abortedAt = Date.now() - started;
            controller.abort(new Error("stopped by the host"));
          }, 50);
        }
        return "42";
      },
      maxPeerRounds: 1_000,
      termination: { maxWallClockMs: 600_000, maxMessages: 1_000_000 },
      signal: controller.signal,
    }));
    await expect(run).rejects.toThrow(/stopped by the host/);
    // The abort fired while the peer rounds were running, not after they had all finished.
    expect(abortedAt).toBeGreaterThan(0);
    expect(abortedAt).toBeLessThan(2_000);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("does not start a round while the previous round's peer is still answering", async () => {
    const counter = { peerCalls: 0 };
    // perSubtaskMs 15,000 leaves 13.5 s of review time, so each round's wait is 5 s (its floor); the peer takes 6 s.
    const result = await runSociety("Answer", CANDIDATES, { societyId: "peer-slow" }, base({
      workerProvider: scriptedProvider(6_000, counter),
      maxPeerRounds: 5,
      termination: { perSubtaskMs: 15_000, maxWallClockMs: 60_000, maxMessages: 1_000_000 },
    }));
    // One peer call per subtask: the first round's peer did not answer in time, so no second round.
    expect(counter.peerCalls).toBe(2);
    expect(result.status).toBe("completed");
    await sleep(6_100); // let the last peer's reply finish inside this test
  }, 40_000);
});
