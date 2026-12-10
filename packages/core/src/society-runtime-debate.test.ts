/**
 * assignmentPolicy "debate" and multi-round peer negotiation. No model runs: members are scripted
 * executors or a scripted ModelProvider.
 *
 * A debate fans each subtask out to `debateFanOut` members (the owner first), runs `debateRounds`
 * rounds (the opening answer, then critique-and-revise rounds in which each member sees the others'
 * previous answers), and picks the subtask's artifact by a vote over the final answers, or by
 * `debateJudge` when one is set.
 */

import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRuntimeOptions,
  type SocietyWorkerExecutorContext,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider } from "./types.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify validate critic review" },
];

const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
  { name: "critic", description: "test verify validate", required: true },
];

// Two lanes: the debated "answer" lane, then a "check" lane that depends on it.
const PLAN = [
  { id: "answer", objective: "What is six times seven?", role: "explore", dependsOn: [], successCriterion: "one number" },
  { id: "check", objective: "Check the number", role: "review", dependsOn: ["answer"], successCriterion: "checked" },
];

interface Call {
  readonly assignee: string;
  readonly subtaskId: string;
  readonly debate: SocietyWorkerExecutorContext["debate"];
  readonly meshInbox: string;
}

function options(
  answer: (assignee: string, call: Call) => string,
  calls: Call[],
  overrides: Partial<SocietyRuntimeOptions> = {}
): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    workerExecutor: async ({ assignee, subtaskId, context, meshInbox }) => {
      if (subtaskId === "check") return "checked";
      const call: Call = { assignee, subtaskId, debate: context.debate, meshInbox };
      calls.push(call);
      return answer(assignee, call);
    },
    maxPeerRounds: 0,
    ...overrides,
  };
}

type Result = Awaited<ReturnType<typeof runSociety>>;

const owner = (result: Result, subtaskId = "answer"): string =>
  result.subtaskExecution?.find((run) => run.subtaskId === subtaskId)?.assignee ?? "";

/** The artifact the owner reported for a subtask, read from the trace. */
const artifactOf = (result: Result, subtaskId = "answer"): string | undefined => {
  for (const event of result.trace.events) {
    const message = (event as { message?: { content?: unknown; metadata?: { subtaskId?: string }; to?: { id?: string } } }).message;
    if (event.kind === "agent.message.sent" && message?.to?.id === "sr-coordinator" && message.metadata?.subtaskId === subtaskId) {
      return String(message.content);
    }
  }
  return undefined;
};

const debateOf = (result: Result, subtaskId = "answer") => result.debates?.find((record) => record.subtaskId === subtaskId);

describe("assignmentPolicy debate", () => {
  it("fans each subtask out to debateFanOut members for debateRounds rounds; direct runs one call", async () => {
    const directCalls: Call[] = [];
    const direct = await runSociety("Answer", CANDIDATES, { societyId: "direct" },
      options((assignee) => `${assignee} says 42`, directCalls));
    expect(directCalls).toHaveLength(1);
    expect(direct.debates).toBeUndefined();

    const debateCalls: Call[] = [];
    const debate = await runSociety("Answer", CANDIDATES, { societyId: "debate" },
      options((assignee) => `${assignee} says 42`, debateCalls, {
        assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 2,
      }));
    expect(debate.status).toBe("completed");
    // fanOut x rounds member calls for the one subtask.
    expect(debateCalls).toHaveLength(3 * 2);
    const record = debateOf(debate);
    expect(record?.subtaskId).toBe("answer");
    expect(record?.owner).toBe(owner(debate));
    expect(record?.debaters[0]).toBe(owner(debate));
    expect([...(record?.debaters ?? [])].sort()).toEqual(["agent-alpha", "agent-beta", "agent-gamma"]);
    expect(record?.rounds.map((round) => round.answers.length)).toEqual([3, 3]);
    // The run's assignee is still the owner; the artifact comes from the debate.
    expect(owner(debate)).toBe(owner(direct));
  });

  it("shows each member the other members' previous answers in every round after the first", async () => {
    const calls: Call[] = [];
    await runSociety("Answer", CANDIDATES, { societyId: "debate-peers" },
      options((assignee, call) => `${assignee} round ${call.debate?.round ?? 0}`, calls, {
        assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 3,
      }));
    expect(calls).toHaveLength(9);
    const opening = calls.filter((call) => call.debate?.round === 1);
    expect(opening).toHaveLength(3);
    for (const call of opening) {
      expect(call.debate?.peerAnswers).toEqual([]);
      expect(call.debate?.rounds).toBe(3);
    }
    const third = calls.filter((call) => call.debate?.round === 3);
    expect(third).toHaveLength(3);
    for (const call of third) {
      const peers = call.debate?.peerAnswers ?? [];
      expect(peers.map((peer) => peer.memberId).sort())
        .toEqual(["agent-alpha", "agent-beta", "agent-gamma"].filter((id) => id !== call.assignee));
      for (const peer of peers) expect(peer.answer).toBe(`${peer.memberId} round 2`);
      expect(call.debate?.previousAnswer).toBe(`${call.assignee} round 2`);
      // A text block carries the same answers for members that read only their inbox.
      expect(call.meshInbox).toContain("DEBATE ROUND 3 OF 3");
      expect(call.meshInbox).toContain(`${peers[0]!.memberId} round 2`);
    }
  });

  it("picks the answer most debaters give, even over the owner's", async () => {
    const calls: Call[] = [];
    let lead = "";
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-vote" },
      options((assignee) => {
        lead ||= assignee; // the first call is the owner's opening answer
        return assignee === lead ? "41" : "42";
      }, calls, { assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 2 }));
    expect(lead).toBe(owner(result));
    const record = debateOf(result);
    expect(record?.decidedBy).toBe("vote");
    expect(record?.winner.answer).toBe("42");
    expect(record?.winner.votes).toBe(2);
    expect(record?.winner.majority).toBe(true);
    expect(record?.winner.memberId).not.toBe(lead);
    expect(artifactOf(result)).toBe("42");
    expect(result.mergedArtifact).not.toContain("41");
  });

  it("counts answers that differ only in case and spacing as one vote, and a tie goes to the owner", async () => {
    const calls: Call[] = [];
    const spaced = await runSociety("Answer", CANDIDATES, { societyId: "debate-spacing" },
      options((assignee) => (assignee === "agent-alpha" ? "Forty  two" : assignee === "agent-beta" ? "forty two " : "41"),
        calls, { assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 1 }));
    expect(debateOf(spaced)?.winner.votes).toBe(2);
    expect(debateOf(spaced)?.winner.answer.trim().toLowerCase().replace(/\s+/g, " ")).toBe("forty two");

    const tied = await runSociety("Answer", CANDIDATES, { societyId: "debate-tie" },
      options((assignee) => `${assignee} answer`, [], { assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 1 }));
    const record = debateOf(tied);
    expect(record?.winner.memberId).toBe(owner(tied));
    expect(record?.winner.votes).toBe(1);
    expect(record?.winner.majority).toBe(false);
    expect(artifactOf(tied)).toBe(`${owner(tied)} answer`);
  });

  it("lets debateJudge pick the winner, and falls back to the vote when the judge names no debater", async () => {
    const answer = (assignee: string) => (assignee === "agent-gamma" ? "gamma's answer" : "the common answer");
    const judgedAnswers: string[] = [];
    const judged = await runSociety("Answer", CANDIDATES, { societyId: "debate-judge" },
      options(answer, [], {
        assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 1,
        debateJudge: async (input) => {
          if (input.subtaskId !== "answer") return input.owner;
          judgedAnswers.push(...input.answers.map((a) => a.memberId));
          return "agent-gamma";
        },
      }));
    expect(judgedAnswers.sort()).toEqual(["agent-alpha", "agent-beta", "agent-gamma"]);
    expect(debateOf(judged)?.decidedBy).toBe("judge");
    expect(debateOf(judged)?.winner.memberId).toBe("agent-gamma");
    expect(artifactOf(judged)).toBe("gamma's answer");

    const misjudged = await runSociety("Answer", CANDIDATES, { societyId: "debate-misjudge" },
      options(answer, [], {
        assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 1,
        debateJudge: () => "nobody",
      }));
    expect(debateOf(misjudged)?.decidedBy).toBe("vote");
    expect(debateOf(misjudged)?.judgeError).toMatch(/nobody/);
    expect(artifactOf(misjudged)).toBe("the common answer");
  });

  it("names the debate's winner, not the owner, as the assignee workerCriterionVerifier checks and its receipt records", async () => {
    const checked: string[] = [];
    const workerCriterionVerifier: SocietyRuntimeOptions["workerCriterionVerifier"] = (input) => {
      if (input.subtaskId === "answer") checked.push(input.assignee);
      return {
        satisfied: true,
        evidence: [{ toolResultId: `tool-${input.subtaskId}`, toolName: "file_read", resultSha256: "a".repeat(64) }],
        reason: "criterion established",
      };
    };
    const receiptFor = (result: Result) =>
      result.criterionVerificationReceipts?.find((receipt) => receipt.subtaskId === "answer");

    const judged = await runSociety("Answer", CANDIDATES, { societyId: "debate-judge-receipt" },
      options((assignee) => (assignee === "agent-gamma" ? "gamma's answer" : "the common answer"), [], {
        assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 1, workerCriterionVerifier,
        debateJudge: (input) => (input.subtaskId === "answer" ? "agent-gamma" : input.owner),
      }));
    expect(owner(judged)).not.toBe("agent-gamma");
    expect(checked).toEqual(["agent-gamma"]);
    expect(receiptFor(judged)?.assignee).toBe("agent-gamma");
    expect(receiptFor(judged)?.status).toBe("verified");

    checked.length = 0;
    let lead = "";
    const voted = await runSociety("Answer", CANDIDATES, { societyId: "debate-vote-receipt" },
      options((assignee) => {
        lead ||= assignee;
        return assignee === lead ? "41" : "42";
      }, [], { assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 1, workerCriterionVerifier }));
    const winner = debateOf(voted)?.winner.memberId;
    expect(winner).toBeDefined();
    expect(winner).not.toBe(lead);
    expect(checked).toEqual([winner]);
    expect(receiptFor(voted)?.assignee).toBe(winner);
  });

  it("passes debateJudge the subtask's abort signal, which follows the run's signal", async () => {
    const run = new AbortController();
    let judgeSignal: AbortSignal | undefined;
    let abortedWhileJudging = false;
    const outcome = runSociety("Answer", CANDIDATES, { societyId: "debate-judge-signal" },
      options(() => "42", [], {
        assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 1, signal: run.signal,
        debateJudge: (input) => {
          judgeSignal = input.signal;
          run.abort();
          abortedWhileJudging = input.signal?.aborted === true;
          return input.owner;
        },
      }));
    await expect(outcome).rejects.toThrow();
    expect(judgeSignal).toBeInstanceOf(AbortSignal);
    expect(abortedWhileJudging).toBe(true);
  });

  it("clamps the fan-out to the society's size and defaults to 3 members and 2 rounds", async () => {
    const calls: Call[] = [];
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-defaults" },
      options((assignee) => assignee, calls, { assignmentPolicy: "debate" }));
    expect(calls).toHaveLength(3 * 2);
    expect(debateOf(result)?.rounds).toHaveLength(2);

    const clampedCalls: Call[] = [];
    await runSociety("Answer", CANDIDATES, { societyId: "debate-clamp" },
      options((assignee) => assignee, clampedCalls, { assignmentPolicy: "debate", debateFanOut: 10, debateRounds: 1 }));
    expect(clampedCalls).toHaveLength(3);

    const pairCalls: Call[] = [];
    const pair = await runSociety("Answer", CANDIDATES, { societyId: "debate-pair" },
      options((assignee) => assignee, pairCalls, { assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 2 }));
    expect(pairCalls).toHaveLength(4);
    expect(debateOf(pair)?.debaters).toHaveLength(2);
  });

  it("counts a debated subtask as one run against maxSubtaskRuns, however many member calls it makes", async () => {
    const calls: Call[] = [];
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-run-cap" },
      options((assignee) => `${assignee} says 42`, calls, {
        assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 2, termination: { maxSubtaskRuns: 1 },
      }));
    // One run: the "answer" lane, debated by 3 members over 2 rounds. The "check" lane is never dispatched.
    expect(calls).toHaveLength(3 * 2);
    expect(result.subtaskExecution?.filter((run) => run.attempts > 0).map((run) => run.subtaskId)).toEqual(["answer"]);
    expect(result.debates?.map((record) => record.subtaskId)).toEqual(["answer"]);
    expect(result.terminatedBy).toBe("maxSubtaskRuns:1");
  });

  it("leaves a failing debater out of the vote and still completes the subtask", async () => {
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-failure" },
      options((assignee) => {
        if (assignee === "agent-gamma") throw new Error("gamma is down");
        return "42";
      }, [], { assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 2 }));
    expect(result.status).toBe("completed");
    const record = debateOf(result);
    expect(record?.winner.answer).toBe("42");
    expect(record?.winner.votes).toBe(2);
    const last = record?.rounds.at(-1)?.answers ?? [];
    expect(last.find((a) => a.memberId === "agent-gamma")?.error).toMatch(/gamma is down/);
  });

  it("gives an empty answer no vote and does not show it to the other members", async () => {
    const calls: Call[] = [];
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-blank" },
      // The owner is the first debater; the two others return only whitespace.
      options((assignee, call) => (assignee === call.debate?.debaters[0] ? "42" : "  \n "), calls, {
        assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 2,
      }));
    expect(result.status).toBe("completed");
    const record = debateOf(result);
    expect(record?.winner.answer).toBe("42");
    expect(record?.winner.memberId).toBe(owner(result));
    expect(record?.winner.votes).toBe(1);
    expect(artifactOf(result)).toBe("42");
    const blanks = (record?.rounds.at(-1)?.answers ?? []).filter((a) => a.memberId !== owner(result));
    expect(blanks.map((a) => a.error)).toEqual(["empty answer", "empty answer"]);
    // In round 2 the owner sees no peer answers: both peers were blank in round 1.
    const ownerRound2 = calls.find((call) => call.assignee === owner(result) && call.debate?.round === 2);
    expect(ownerRound2?.debate?.peerAnswers).toEqual([]);
  });

  it("fails the subtask when every debater's answer is empty", async () => {
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-all-blank" },
      options(() => "", [], { assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 1 }));
    expect(result.subtaskExecution?.find((run) => run.subtaskId === "answer")?.state).toBe("failed");
    expect(debateOf(result)).toBeUndefined();
  });

  it("fails the subtask when every debater fails", async () => {
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-all-fail" },
      options(() => { throw new Error("all down"); }, [], {
        assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 1,
      }));
    expect(result.status).not.toBe("completed");
    expect(result.subtaskExecution?.find((run) => run.subtaskId === "answer")?.state).toBe("failed");
  });

  it("runs model members and puts the other members' answers into the critique round's input", async () => {
    const inputs: string[] = [];
    const judged: string[] = [];
    const provider: ModelProvider = {
      id: "scripted-debaters",
      supports: ["text"] as const,
      async generate(request) {
        const text = request.messages
          .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
          .join("\n");
        if (!text.includes("six times seven")) return { content: "checked" };
        // With no debateJudge, the workerProvider is asked once to group the final answers.
        if (text.includes("DEBATE JUDGE")) {
          judged.push(text);
          return { content: '{"clusters":[["agent-alpha","agent-beta","agent-gamma"]]}' };
        }
        inputs.push(text);
        const member = request.agent.id.replace(/^worker-/, "");
        return { content: text.includes("DEBATE ROUND 2 OF 2") ? "revised 42" : `${member} opening` };
      },
    };
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-model" }, {
      roles: ROLES,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider(PLAN),
      workerProvider: provider,
      maxPeerRounds: 0,
      assignmentPolicy: "debate",
      debateFanOut: 3,
      debateRounds: 2,
    });
    expect(inputs).toHaveLength(6);
    const critiques = inputs.filter((text) => text.includes("DEBATE ROUND 2 OF 2"));
    expect(critiques).toHaveLength(3);
    for (const text of critiques) expect(text).toMatch(/agent-(alpha|beta|gamma) opening/);
    expect(artifactOf(result)).toBe("revised 42");
    expect(debateOf(result)?.winner.votes).toBe(3);
    expect(judged).toHaveLength(1);
    expect(debateOf(result)).toMatchObject({ clusteredBy: "model", clusters: [["agent-alpha", "agent-beta", "agent-gamma"]], decidedBy: "vote" });
  });

  it("rejects a debateFanOut or debateRounds that is not a positive integer", async () => {
    for (const bad of [{ debateFanOut: 0 }, { debateRounds: 0 }, { debateFanOut: 1.5 }, { debateRounds: -1 }]) {
      await expect(runSociety("Answer", CANDIDATES, {}, options(() => "x", [], { assignmentPolicy: "debate", ...bad })))
        .rejects.toThrow(RangeError);
    }
  });
});

describe("maxPeerRounds", () => {
  const negotiations = (result: Result) =>
    result.trace.events.filter((event) => event.kind === "agent.negotiation.updated");

  it("runs maxPeerRounds rounds after each subtask, rotating through the other members", async () => {
    const run = (maxPeerRounds: number) => runSociety("Answer", CANDIDATES, { societyId: `peers-${maxPeerRounds}` },
      options((assignee) => assignee, [], { maxPeerRounds }));
    const fromOwner = (result: Result) => negotiations(result)
      .map((event) => (event as { negotiation?: { from?: { id: string }; to?: { id: string } } }).negotiation)
      .filter((move) => move?.from?.id === owner(result))
      .map((move) => move?.to?.id);
    expect(negotiations(await run(0))).toHaveLength(0);
    const one = await run(1);
    expect(negotiations(one)).toHaveLength(2); // one round for each of the two subtasks
    expect(fromOwner(one)).toHaveLength(1);
    const three = await run(3);
    expect(negotiations(three)).toHaveLength(6);
    const others = ["agent-alpha", "agent-beta", "agent-gamma"].filter((id) => id !== owner(three));
    expect(fromOwner(three)).toEqual([others[0], others[1], others[0]]);
  });

  it("rejects a maxPeerRounds that is not a non-negative integer", async () => {
    for (const maxPeerRounds of [-1, 1.5, Number.POSITIVE_INFINITY, Number.NaN]) {
      await expect(runSociety("Answer", CANDIDATES, {}, options(() => "x", [], { maxPeerRounds })))
        .rejects.toThrow(RangeError);
    }
  });
});

describe("debate pacing options", () => {
  it("debateParallel runs a round's members at once", async () => {
    const calls: Call[] = [];
    let inFlight = 0;
    let peak = 0;
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-parallel" },
      options(() => "42", calls, {
        assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 2, debateParallel: true,
        workerExecutor: async ({ assignee, subtaskId, context, meshInbox }) => {
          if (subtaskId === "check") return "checked";
          calls.push({ assignee, subtaskId, debate: context.debate, meshInbox });
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
          inFlight--;
          return "42";
        },
      }));
    expect(peak).toBe(3);
    expect(calls).toHaveLength(6);
    expect(result.status).toBe("completed");
  });

  it("debateStopOnConsensus stops after a unanimous round", async () => {
    const calls: Call[] = [];
    const result = await runSociety("Answer", CANDIDATES, { societyId: "debate-early-stop" },
      options(() => "42", calls, { assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 3, debateStopOnConsensus: true }));
    expect(calls).toHaveLength(3);
    expect(debateOf(result)?.rounds).toHaveLength(1);
    expect(debateOf(result)?.stoppedAfterRound).toBe(1);
  });
});
