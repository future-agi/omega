import { expect, it } from "vitest";
import {
  agent, createAuctionSwarm, createDebate, createJudgeCouncil, createMaltSwarm, createMajorityVoting, createMixtureOfAgents, createOmega,
  type Message, type ModelProvider, type ModelRequest
} from "./index.js";

// The caller's history ends in a proposal; each orchestration then sends its own runtime-authored prompt.
const history: Message[] = [{ role: "user", content: "Check record 7." }, { role: "assistant", content: "Found record 7. Shall I run update_record?" }];

function writerTool(writes: number[]) {
  return { name: "update_record", description: "Update the record.", mutating: true, approval: "never" as const,
    inputSchema: { type: "object" }, execute: () => { writes.push(1); return { updated: true }; } };
}

/** Acts on the follow-through note with update_record; otherwise answers with `answer(request)`. */
function actor(id: string, notes: string[], answer: (request: ModelRequest) => string): ModelProvider {
  return { id, supports: ["text", "tools", "json"], async generate(request) {
    const last = request.messages.at(-1);
    if (last?.role === "user" && last.metadata?.runtimeContinuation === "action_follow_through") {
      notes.push(id);
      return { content: "", toolCalls: [{ id: `write-${notes.length}`, name: "update_record", arguments: { id: 7 } }] };
    }
    if (last?.role === "tool") return { content: "Updated." };
    return { content: answer(request) };
  } };
}

function app(writes: number[], notes: string[], judge: (request: ModelRequest) => string) {
  const text = actor("text-model", notes, () => "An answer.");
  const json = actor("judge-model", notes, judge);
  return createOmega({ providers: [text, json], streaming: "off", autoTracing: false, tools: [writerTool(writes)],
    agents: [
      agent({ id: "pro", instructions: "Argue.", model: text.id, tools: ["update_record"] }),
      agent({ id: "con", instructions: "Argue.", model: text.id, tools: ["update_record"] }),
      agent({ id: "plain", instructions: "Answer.", model: text.id }),
      agent({ id: "judge", instructions: "Judge.", model: json.id, tools: ["update_record"] })
    ] });
}

it("debate turns and the verdict are runtime-authored, not the user's reply to a proposal", async () => {
  const writes: number[] = [], notes: string[] = [];
  const result = await createDebate({ app: app(writes, notes, () => JSON.stringify({ winner: "pro", rationale: "Clearer." })),
    pro: "pro", con: "con", judge: "judge", rounds: 1 }).run("Is record 7 current?", { history });
  expect(result.verdict.winner).toBe("pro");
  expect({ notes: notes.length, writes: writes.length }).toEqual({ notes: 0, writes: 0 });
});

it("a judge council's scoring prompt is runtime-authored", async () => {
  const writes: number[] = [], notes: string[] = [];
  const council = createJudgeCouncil({ app: app(writes, notes,
    () => JSON.stringify({ scores: [{ candidateId: "a", score: 1, rationale: "Fine." }] })), judges: ["judge"], rubric: "Correctness." });
  const result = await council.score("Is record 7 current?", [{ id: "a", output: "Yes." }], { history });
  expect(result.ranking[0]?.candidateId).toBe("a");
  expect({ notes: notes.length, writes: writes.length }).toEqual({ notes: 0, writes: 0 });
});

it("a mixture aggregator prompt is runtime-authored", async () => {
  const writes: number[] = [], notes: string[] = [];
  const mixture = createMixtureOfAgents({ app: app(writes, notes, () => "Aggregated."), proposers: ["plain"], aggregator: "judge" });
  const result = await mixture.run("Is record 7 current?", { history });
  expect(result.output).toBe("Aggregated.");
  expect({ notes: notes.length, writes: writes.length }).toEqual({ notes: 0, writes: 0 });
});

it("a majority-voting tie-breaker input is runtime-authored", async () => {
  const writes: number[] = [], notes: string[] = [];
  let vote = 0;
  const voters = actor("vote-model", notes, () => (vote++ % 2 === 0 ? "Yes." : "No."));
  const breaker = actor("break-model", notes, () => JSON.stringify({ key: "yes" }));
  const omega = createOmega({ providers: [voters, breaker], streaming: "off", autoTracing: false, tools: [writerTool(writes)],
    agents: [
      agent({ id: "v1", instructions: "Vote.", model: voters.id }),
      agent({ id: "v2", instructions: "Vote.", model: voters.id }),
      agent({ id: "tb", instructions: "Break ties.", model: breaker.id, tools: ["update_record"] })
    ] });
  const voting = createMajorityVoting({ app: omega, voters: ["v1", "v2"], tieBreaker: "tb",
    normalize: (answer: string) => answer.toLowerCase().replace(/\W/g, "") });
  await voting.run({ input: "Is record 7 current?", history }).catch(() => undefined);
  expect({ notes: notes.length, writes: writes.length }).toEqual({ notes: 0, writes: 0 });
});

it("a MALT swarm's verifier and refiner prompts are runtime-authored", async () => {
  const writes: number[] = [], notes: string[] = [];
  const omega = app(writes, notes, () => JSON.stringify({ verdict: "fail", issues: ["Name the record."] }));
  const malt = createMaltSwarm(omega, { creator: "plain", verifiers: ["judge"], refiner: "pro", rounds: 1 });
  const result = await malt.run("Summarise record 8 only.", { history });
  expect(result.final).toBe("rounds_exhausted");
  expect({ notes: notes.length, writes: writes.length }).toEqual({ notes: 0, writes: 0 });
});

it("a MALT swarm's creator still reads the caller's task as the reply", async () => {
  const writes: number[] = [], notes: string[] = [];
  const omega = app(writes, notes, () => JSON.stringify({ verdict: "pass", issues: [] }));
  const malt = createMaltSwarm(omega, { creator: "pro", verifiers: ["judge"], refiner: "con" });
  const result = await malt.run("Yes, go ahead.", { history });
  expect(result.final).toBe("verified");
  expect({ notes, writes: writes.length }).toEqual({ notes: ["text-model"], writes: 1 });
});

it("an auction swarm's bid prompt is runtime-authored; the award run still reads the caller's task", async () => {
  const writes: number[] = [], notes: string[] = [];
  const omega = app(writes, notes, () => JSON.stringify({ confidence: 0.9 }));
  const auction = createAuctionSwarm(omega, { bidders: ["judge"] });
  const result = await auction.run("Yes, go ahead.", { history });
  expect(result.winner).toBe("judge");
  // Only the award run, which receives the caller's own task, gets the note.
  expect({ notes, writes: writes.length }).toEqual({ notes: ["judge-model"], writes: 1 });
});
