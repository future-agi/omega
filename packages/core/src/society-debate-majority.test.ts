/**
 * F-L07-11: a debate with no `debateJudge` no longer keeps the owner's answer when the majority words the
 * same answer differently. The audit's probe p1d is the fixture: three members answer "What is the capital
 * of Australia?" with "Sydney." (the owner), "The capital is Canberra." and "Canberra (ACT)".
 *
 * - With a `workerProvider`, that model is asked to group equivalent final answers, and the vote runs over
 *   the groups: Canberra wins 2 of 3.
 * - Without a model, a normalized final answer (the last line; its quoted span or numbers when it has them)
 *   is voted on; when no group has a majority the record says `decidedBy: "owner-fallback"` and carries a
 *   dissent, instead of `decidedBy: "vote"`.
 */
import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyCandidate } from "./society-runtime.js";
import { normalizedSocietyDebateAnswer, runSocietyDebate, type SocietyDebateMajority } from "./society-debate.js";
import { functionModel } from "./testing.js";
import type { Message, ModelRequest } from "./types.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" },
  { id: "bo", name: "Bo", capabilities: "implements and writes code" }
];
const ROLES = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true },
  { name: "builder", description: "implements and writes code", required: true }
];
const QUESTION = "What is the capital of Australia?";
// Two subtasks, so the plan runs as given: `q` is p1d's question, `r` one on which every member agrees.
const PLAN = [
  { id: "q", objective: QUESTION, role: "explore", dependsOn: [], successCriterion: "a city" },
  { id: "r", objective: "Name the largest city of Australia.", role: "review", dependsOn: [], successCriterion: "a city" }
];
const ANSWERS: Readonly<Record<string, string>> = { ana: "Sydney.", cy: "The capital is Canberra.", bo: "Canberra (ACT)" };
const majority: SocietyDebateMajority = (votes) => votes.filter((v) => v.approve).length * 2 > votes.length;

const text = (messages: readonly Message[]): string =>
  messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");

/** The p1d members as a model: each answers by its id; the debate judge's request on `q` gets `judgeReply`. */
function p1dModel(judgeReply: string) {
  const judgeRequests: ModelRequest[] = [];
  const model = functionModel({
    id: "p1d",
    respond: (request) => {
      const prompt = text(request.messages);
      if (prompt.includes("DEBATE JUDGE")) {
        judgeRequests.push(request);
        return prompt.includes(QUESTION) ? judgeReply : '{"clusters":[["ana","cy","bo"]]}';
      }
      const asked = /You are agent (\w+)\. Complete subtask (\w+):/u.exec(prompt);
      if (asked === null) return "{}";
      return asked[2] === "q" ? ANSWERS[asked[1]!]! : "Sydney";
    }
  });
  return { model, judgeRequests };
}

const p1dDebate = (extra: Partial<Parameters<typeof runSocietyDebate>[0]> = {}) =>
  runSocietyDebate({
    societyId: "deb", subtaskId: "q", objective: QUESTION, debaters: ["ana", "cy", "bo"], rounds: 2, majority,
    execute: async (id) => ANSWERS[id]!,
    ...extra
  });

describe("p1d (Sydney / Canberra / Canberra (ACT)): a debate without a debateJudge", () => {
  it("with a cluster model, the model groups equivalent answers and the vote over groups keeps Canberra", async () => {
    const { model, judgeRequests } = p1dModel('{"clusters":[["ana"],["cy","bo"]]}');
    const debate = await p1dDebate({ clusterModel: model });
    expect(debate.decidedBy).toBe("vote");
    expect(debate.clusteredBy).toBe("model");
    expect(debate.clusters).toEqual([["ana"], ["cy", "bo"]]);
    expect(debate.winner).toEqual({ memberId: "cy", answer: "The capital is Canberra.", votes: 2, majority: true });
    expect(debate.dissent).toBeUndefined();
    expect(judgeRequests).toHaveLength(1);
    const asked = text(judgeRequests[0]!.messages);
    expect(asked).toContain(QUESTION);
    for (const [member, answer] of Object.entries(ANSWERS)) expect(asked).toContain(`id=${member}: ${answer}`);
  });

  it("without a model, no normalized answer has a majority: decidedBy owner-fallback, with a dissent", async () => {
    const debate = await p1dDebate();
    expect(debate.decidedBy).toBe("owner-fallback");
    expect(debate.clusteredBy).toBe("normalized");
    expect(debate.winner).toEqual({ memberId: "ana", answer: "Sydney.", votes: 1, majority: false });
    expect(debate.dissent).toEqual({
      dissenters: ["cy", "bo"],
      reason: "No group of equivalent final answers had a majority (largest 1 of 3); the owner's answer was kept."
    });
  });

  it("a judge reply that is not clusters falls back to the normalized vote and says why", async () => {
    const { model } = p1dModel("Canberra, obviously.");
    const debate = await p1dDebate({ clusterModel: model });
    expect(debate.clusteredBy).toBe("normalized");
    expect(debate.decidedBy).toBe("owner-fallback");
    expect(debate.judgeError).toContain("held no clusters");
  });
});

describe("runSociety: the workerProvider is the default debate judge", () => {
  const society = (options: Parameters<typeof runSociety>[3]) =>
    runSociety("Australia questions", CANDIDATES, { societyId: "deb" }, {
      roles: ROLES,
      decompositionProvider: createMockDecompositionProvider(PLAN),
      maxPeerRounds: 0,
      assignmentPolicy: "debate",
      debateFanOut: 3,
      debateRounds: 2,
      ...options
    });

  it("with a workerProvider and no debateJudge, the model groups the answers and Canberra wins 2 of 3", async () => {
    const { model, judgeRequests } = p1dModel('{"clusters":[["ana"],["cy","bo"]]}');
    const result = await society({ workerProvider: model });
    const q = result.debates!.find((debate) => debate.subtaskId === "q")!;
    expect(q).toMatchObject({ decidedBy: "vote", clusteredBy: "model", winner: { votes: 2, majority: true } });
    expect(q.winner.answer).toMatch(/Canberra/u);
    expect(judgeRequests).toHaveLength(2);
  });

  it("with a workerExecutor and no model, p1d records owner-fallback and a dissent naming the other two", async () => {
    const result = await society({ workerExecutor: async ({ subtaskId, assignee }) => subtaskId === "q" ? ANSWERS[assignee]! : "Sydney" });
    const q = result.debates!.find((debate) => debate.subtaskId === "q")!;
    expect(q.decidedBy).toBe("owner-fallback");
    expect(q.winner.memberId).toBe(q.owner);
    expect([...q.dissent!.dissenters].sort()).toEqual(q.debaters.filter((id) => id !== q.owner).sort());
    expect(result.debates!.find((debate) => debate.subtaskId === "r")).toMatchObject({ decidedBy: "vote", winner: { votes: 3, majority: true } });
  });

  it("with dissent capture on, the register holds only the members outside the kept group", async () => {
    const { model } = p1dModel('{"clusters":[["ana"],["cy","bo"]]}');
    const judged = await society({ workerProvider: model, dissent: { enabled: true } });
    expect(judged.dissent?.records.map((record) => record.raisedBy.id)).toEqual(["ana"]);
    const fallback = await society({
      workerExecutor: async ({ subtaskId, assignee }) => subtaskId === "q" ? ANSWERS[assignee]! : "Sydney",
      dissent: { enabled: true }
    });
    const q = fallback.debates!.find((debate) => debate.subtaskId === "q")!;
    expect(fallback.dissent?.records.map((record) => record.raisedBy.id).sort()).toEqual(q.debaters.filter((id) => id !== q.owner).sort());
    expect(fallback.dissent?.records[0]?.grounds).toContain("no majority");
  });
});

describe("normalized final answers, without a model", () => {
  const run = (answers: Record<string, string>) =>
    runSocietyDebate({
      societyId: "s", subtaskId: "t", objective: "How many?", debaters: Object.keys(answers), rounds: 1, majority,
      execute: async (id) => answers[id]!
    });

  it("the numbers on the last line decide: two members who say 42 in different words outvote the owner", async () => {
    const debate = await run({ a: "Adding them up.\nThe answer is 41.", b: "42", c: "So the total is 42." });
    expect(debate.decidedBy).toBe("vote");
    expect(debate.winner).toEqual({ memberId: "b", answer: "42", votes: 2, majority: true });
    expect(debate.clusters).toEqual([["a"], ["b", "c"]]);
  });

  // Verify HIGH-2: numbers alone were the key whatever the words, so different answers that share a number merged
  // into a false majority and the members who disagreed were not raised as dissent.
  it("answers that share a number but name different things stay apart: owner-fallback, every other member dissents", async () => {
    for (const answers of [
      { a: "Step 1: Sydney", b: "Step 1: Canberra", c: "Step 1: Melbourne" },
      { a: "Sydney, the capital since 1901.", b: "Canberra, the capital since 1913.", c: "Melbourne, the capital since 1913." }
    ]) {
      const debate = await run(answers);
      expect(debate.clusters).toEqual([["a"], ["b"], ["c"]]);
      expect(debate.decidedBy).toBe("owner-fallback");
      expect(debate.winner).toEqual({ memberId: "a", answer: answers.a, votes: 1, majority: false });
      expect(debate.dissent?.dissenters).toEqual(["b", "c"]);
    }
  });

  it("the numbers alone are the key only when nothing but filler words surround them", () => {
    expect(normalizedSocietyDebateAnswer("So the total is 42.")).toBe("42");
    expect(normalizedSocietyDebateAnswer("The answer is 41.")).toBe("41");
    expect(normalizedSocietyDebateAnswer("Final answer: 1,024")).toBe("1024");
    expect(normalizedSocietyDebateAnswer("Step 1: Canberra")).toBe("step 1 canberra");
    expect(normalizedSocietyDebateAnswer("Canberra, the capital since 1913.")).toBe("canberra capital since 1913");
    expect(normalizedSocietyDebateAnswer("Melbourne, the capital since 1913.")).toBe("melbourne capital since 1913");
    expect(normalizedSocietyDebateAnswer("$42")).not.toBe(normalizedSocietyDebateAnswer("42%"));
    expect(normalizedSocietyDebateAnswer("3.5.2")).not.toBe(normalizedSocietyDebateAnswer("3.5"));
    expect(normalizedSocietyDebateAnswer("12345678901234567891")).not.toBe(normalizedSocietyDebateAnswer("12345678901234567890"));
  });

  // The same class of false merge: a combining mark or a minus sign dropped made different answers one key.
  it("keeps combining marks and the U+2212 minus sign, and composes text first", async () => {
    // Devanagari: the vowel sign U+093E is a combining mark, so dropping it made two words one.
    expect(normalizedSocietyDebateAnswer("\u0915\u092e\u093e")).toBe("\u0915\u092e\u093e");
    expect(normalizedSocietyDebateAnswer("\u0915\u092e\u093e")).not.toBe(normalizedSocietyDebateAnswer("\u0915\u092e"));
    // The decomposed and composed forms of one word are one key.
    expect(normalizedSocietyDebateAnswer("Cafe\u0301")).toBe(normalizedSocietyDebateAnswer("caf\u00e9"));
    expect(normalizedSocietyDebateAnswer("caf\u00e9")).not.toBe(normalizedSocietyDebateAnswer("cafe"));
    expect(normalizedSocietyDebateAnswer("\u22125")).toBe("-5");
    const debate = await run({ a: "-5", b: "The answer is \u22125.", c: "5" });
    expect(debate.clusters).toEqual([["a", "b"], ["c"]]);
    expect(debate.decidedBy).toBe("vote");
    expect(debate.winner).toEqual({ memberId: "a", answer: "-5", votes: 2, majority: true });
  });

  it("extracts the last line, an answer label, a quoted span, numbers, then lowercased words without articles", () => {
    expect(normalizedSocietyDebateAnswer("Working...\nFinal answer: 1,024 bytes")).toBe("1024 bytes");
    expect(normalizedSocietyDebateAnswer('I would pick "Blue Whale".')).toBe("blue whale");
    expect(normalizedSocietyDebateAnswer("The capital is Canberra.")).toBe("capital is canberra");
    expect(normalizedSocietyDebateAnswer("  Forty  Two ")).toBe("forty two");
    expect(normalizedSocietyDebateAnswer("-3.50")).toBe("-3.5");
    expect(normalizedSocietyDebateAnswer("The.")).toBe("the.");
    // A digit inside a word is not a number: these stay words, so they do not all match as "2".
    expect(normalizedSocietyDebateAnswer("build v1.2 on r2")).toBe("build v1 2 on r2");
    expect(normalizedSocietyDebateAnswer("a-r2")).toBe("r2");
  });
});
