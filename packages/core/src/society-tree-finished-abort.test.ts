/**
 * runSocietyTree stops every call it started once its result is final (SOC-S6-b, R1).
 *
 * After a member's subtask, the dispatch asks a peer to validate the approach and waits `peerWaitMs` for the reply
 * (society-runtime.ts). A peer still answering then was neither awaited nor aborted: the tree returned, and the call
 * kept running and billing. `omega society run --route tree` printed its result and then waited for that call, past
 * its time limit on a slow model. Every model here is scripted; the peer's reply would come only after 20 s.
 *
 * A peer stopped that way writes no reply into the run's shared memory: its handler stored the
 * placeholder `peer-reply:<id>` as if the peer had answered.
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  InMemorySharedMemoryPlanePersistence,
  type SharedMemoryPlaneScopeKey,
  type SharedMemoryPlaneSnapshot
} from "./shared-memory-plane.js";
import { createCapabilityScorerProvider } from "./society-default-bidder.js";
import { createMockDecompositionProvider, runSocietyTree, type Charter } from "./society-tree.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const candidates = [
  { id: "a", name: "A", capabilities: "research explore" },
  { id: "b", name: "B", capabilities: "implement" },
  { id: "c", name: "C", capabilities: "review" },
];
const charter: Charter = { goal: "Inspect the evidence", successCriteria: ["inspected"],
  budget: { steps: 4, depthRemaining: 0 }, authorityScope: ["inspect"] };
const decompositionProvider = createMockDecompositionProvider([
  { id: "inspect", objective: "Inspect evidence", role: "explore", dependsOn: [], successCriterion: "inspected" },
]);
/** The question the dispatch sends a peer (society-runtime.ts). */
const PEER_QUESTION = "Can you validate my approach for subtask";

const timers = new Set<ReturnType<typeof setTimeout>>();
afterAll(() => { for (const timer of timers) clearTimeout(timer); });

function promptOf(request: ModelRequest): string {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
}

/** Answers every call at once, except a peer negotiation, which replies only after `holdMs` and rejects when aborted. */
function heldPeerModel(holdMs = 20_000) {
  const peerCalls: Array<{ readonly signal: AbortSignal | undefined; aborted: boolean; answered: boolean }> = [];
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  const provider: ModelProvider = {
    id: "worker",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (!promptOf(request).includes(PEER_QUESTION)) return { content: "Evidence inspected.", usage };
      const call = { signal: request.signal, aborted: false, answered: false };
      peerCalls.push(call);
      return await new Promise<ModelResponse>((resolve, reject) => {
        const timer = setTimeout(() => { timers.delete(timer); call.answered = true; resolve({ content: "Looks right.", usage }); }, holdMs);
        timers.add(timer);
        request.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          timers.delete(timer);
          call.aborted = true;
          reject(request.signal?.reason instanceof Error ? request.signal.reason : new Error("aborted"));
        }, { once: true });
      });
    }
  };
  return { provider, peerCalls };
}

describe("runSocietyTree stops the calls still running once its result is final", () => {
  it("aborts a peer negotiation it stopped waiting for, and does not wait for it", async () => {
    const model = heldPeerModel();
    const startedAt = Date.now();
    const result = await runSocietyTree(charter, candidates, { quorum: 1 }, {
      runtimeOptions: { maxPeerRounds: 1, decompositionProvider, workerProvider: model.provider, emergenceProvider: createCapabilityScorerProvider(),
        // One opt-in in-lane review: 15 s per subtask leaves a 5 s peer wait.
        termination: { perSubtaskMs: 15_000 } },
    });
    const elapsedMs = Date.now() - startedAt;
    // Read when the call returns: the peer calls' state at that moment, before any later timer could run.
    const atReturn = model.peerCalls.map((call) => ({ signal: call.signal !== undefined, aborted: call.aborted, answered: call.answered }));

    expect(result.rootResult.runResult.terminatedBy).toBeUndefined();
    expect(elapsedMs).toBeLessThan(10_000);
    expect(atReturn.length).toBeGreaterThan(0);
    for (const call of atReturn) expect(call).toEqual({ signal: true, aborted: true, answered: false });
    // The reason names the finish, not a deadline or a caller's cancellation.
    for (const call of model.peerCalls) expect((call.signal?.reason as Error | undefined)?.message).toMatch(/^Society tree finished/u);
  }, 30_000);

  it("keeps the caller's own abort reason: a cancelled tree still rejects with it", async () => {
    const model = heldPeerModel();
    const controller = new AbortController();
    const reason = Object.assign(new Error("the caller stopped the run"), { name: "AbortError" });
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, {
      signal: controller.signal,
      runtimeOptions: { maxPeerRounds: 1, decompositionProvider, workerProvider: model.provider, emergenceProvider: createCapabilityScorerProvider(),
        termination: { perSubtaskMs: 15_000 } },
    });
    // Abort while the peer negotiation is held: the first peer call is the moment the member's work is done.
    const deadline = Date.now() + 10_000;
    while (model.peerCalls.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(model.peerCalls.length).toBeGreaterThan(0);
    controller.abort(reason);
    await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "the caller stopped the run" });
    for (const call of model.peerCalls) {
      expect(call.aborted).toBe(true);
      expect((call.signal?.reason as Error | undefined)?.message).toBe("the caller stopped the run");
    }
  }, 30_000);
});

/** Keeps every snapshot the run's shared memory saves, as JSON, so a test can look for a record by its text. */
class RecordingPersistence extends InMemorySharedMemoryPlanePersistence {
  readonly saved: string[] = [];

  override async save(key: SharedMemoryPlaneScopeKey, snapshot: SharedMemoryPlaneSnapshot): Promise<void> {
    this.saved.push(JSON.stringify(snapshot));
    await super.save(key, snapshot);
  }
}

const TENANT = "tenant-peer-abort";

/** Runs the tree with a shared memory that records its saves, then waits for the peer handler, which settles after the tree returned. */
async function runWithSharedMemory(model: ReturnType<typeof heldPeerModel>): Promise<string> {
  const persistence = new RecordingPersistence();
  await runSocietyTree(charter, candidates, { quorum: 1, tenantId: TENANT }, {
    runtimeOptions: { maxPeerRounds: 1, decompositionProvider, workerProvider: model.provider, emergenceProvider: createCapabilityScorerProvider(),
      sharedMemory: { tenantId: TENANT, persistence }, termination: { perSubtaskMs: 15_000 } },
  });
  await new Promise((resolve) => setTimeout(resolve, 500));
  return persistence.saved.join("\n");
}

describe("a peer stopped by that abort writes no reply into the run's shared memory", () => {
  it("an aborted peer negotiation writes no 'peer-reply:<id>' record", async () => {
    // Held 8 s, past the 5 s opt-in peer wait: the tree returns first and aborts the call.
    const model = heldPeerModel(8_000);
    const saved = await runWithSharedMemory(model);
    expect(model.peerCalls.length).toBeGreaterThan(0);
    for (const call of model.peerCalls) expect({ aborted: call.aborted, answered: call.answered }).toEqual({ aborted: true, answered: false });
    expect(saved).not.toContain("peer-reply:");
    expect(saved).not.toContain("\"peer-negotiation-reply\"");
  }, 30_000);

  it("control: a peer that answers still writes its reply", async () => {
    const model = heldPeerModel(0);
    const saved = await runWithSharedMemory(model);
    expect(model.peerCalls.length).toBeGreaterThan(0);
    for (const call of model.peerCalls) expect(call.answered).toBe(true);
    expect(saved).toContain("\"peer-negotiation-reply\"");
    expect(saved).toContain("Looks right.");
  }, 30_000);
});
