/** What stands above and below an answer after work with a team. The results have the form of real ones of `delegate_to_society`. */
import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type JsonObject,
  type ModelProvider,
  type ToolDefinition,
} from "@omega/core";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import { HELPERS_ARE_MISSING, withPlainTeamWords } from "./team-notice.js";

const ANSWER = "1. Hot-air balloon ride\n2. Custom photo book";
const member = (subtaskId: string, status = "succeeded"): JsonObject => ({ subtaskId, status });
const team = (over: JsonObject): JsonObject => ({
  ok: false,
  executionSucceeded: false,
  answerConstraint: "This delegation did NOT succeed: ...",
  admission: { decision: "fan_out", admittedChildCount: 2, fanOutExecuted: true },
  completedMemberCount: 2,
  completedMemberResults: [member("balloon"), member("book")],
  mergedArtifact: "A balloon ride. A photo book.",
  terminationReason: "failed",
  ...over,
});

const ALL_THERE = {
  "a good result without the exact word of its goal": team({
    completedMemberCount: 1,
    completedMemberResults: [member("balloon", "criterion_unmet"), member("book")],
  }),
  "results that no check has proven": team({ completedMemberResults: [], advisoryMemberCount: 2 }),
} satisfies Record<string, JsonObject>;

const REFUSED_PLAN: JsonObject = {
  ok: false,
  executionSucceeded: false,
  control: "return_to_root",
  admission: { decision: "rejected", reason: "duplicate-objective", admittedChildCount: 0 },
  message: "Nothing was dispatched.",
};

const FOUR_OF_SIX = ["a", "b", "c", "d"].map((name) => member(name));
const MISSING = {
  "its time was over, and it names only the parts that were done": team({
    admission: null,
    completedMemberResults: FOUR_OF_SIX,
    terminationReason: "terminated: maxWallClockMs:300000",
  }),
  "it was let run three times and had six parts": team({
    completedMemberResults: [member("a", "criterion_unmet"), member("b"), member("c")],
    terminationReason: "terminated: maxSubtaskRuns:3",
  }),
  "one came back with empty words and is listed as done": team({
    completedMemberResults: [member("balloon"), member("book"), member("watch")],
  }),
  "three of five came back": team({
    admission: { decision: "fan_out", admittedChildCount: 5, fanOutExecuted: false },
    completedMemberResults: [member("balloon", "criterion_unmet"), member("book")],
  }),
  "one of them failed": team({
    completedMemberResults: [member("balloon", "criterion_unmet"), member("book", "failed")],
  }),
  "none came back": team({ completedMemberResults: [], completedMemberCount: 0 }),
  "one missed the word of its goal, and in a plan of the team's own nobody can see who never came":
    team({
      admission: null,
      completedMemberResults: [member("balloon", "criterion_unmet"), member("book")],
    }),
  "it is in a state that is not known here": team({
    completedMemberResults: [member("balloon", "criterion_unmet"), member("book", "paused")],
  }),
  "nothing was made of their work": team({
    completedMemberResults: [member("balloon", "criterion_unmet"), member("book")],
    mergedArtifact: " ",
  }),
  "the whole call broke": { ok: false, executionSucceeded: false, message: "failed: no model" },
  "a failure in a form that is not known here": { answerConstraint: "Do not say it is done." },
} satisfies Record<string, JsonObject>;

/** One turn of a chat: the lead calls the team once for each result, then answers. */
async function turn(results: readonly JsonObject[], json = false) {
  const heard: string[] = [];
  let calls = 0;
  const delegate: ToolDefinition = {
    name: "delegate_to_society",
    description: "Starts agents.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true },
    execute: () => results[calls++]!,
  };
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async (request) => {
      if (request.agent.id !== "lead") return { content: "VERDICT: CORRECT" };
      heard.push(JSON.stringify(request.messages));
      return calls < results.length
        ? { content: "", toolCalls: [{ id: `d${calls}`, name: delegate.name, arguments: {} }] }
        : { content: ANSWER };
    },
  };
  const { app } = createChatOmegaRuntime({
    args: [],
    cfgArgs: [],
    provider,
    model: provider.id,
    tools: [delegate],
    memory: new InMemoryMemoryStore(),
    approveTool: () => ({ approved: true }),
    sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(),
    isTty: !json,
    json,
    io: { env: {} },
  });
  const spec = {
    id: "lead",
    name: "Lead",
    instructions: "Do the work.",
    model: provider.id,
    sandbox: { mode: "none" as const },
    tools: [delegate.name],
  };
  app.registerAgent({ spec, tools: [delegate] });
  const output = await app.runtime.run(spec, { input: "two ideas for a present, two helpers" });
  return { output, heard };
}

describe("the answer after work with a team", () => {
  it.each(Object.entries(ALL_THERE))("is the answer alone: %s", async (_name, result) => {
    const { output, heard } = await turn([result]);
    expect(output.content).toBe(ANSWER);
    // The model has heard what it may not claim, and the record of the run holds the whole notice.
    expect(heard.at(-1)).toContain("This delegation did NOT succeed");
    expect(output.metadata?.["societyAnswerQualification"]).toMatchObject({
      failedDelegations: 1,
      notice: expect.stringContaining("UNSUPPORTED as a whole"),
    });
  });

  it("is the answer alone when a first plan was refused and the second one worked", async () => {
    const worked = team({ ok: true, executionSucceeded: true });
    delete (worked as Record<string, unknown>)["answerConstraint"];
    expect((await turn([REFUSED_PLAN, worked])).output.content).toBe(ANSWER);
    expect((await turn([REFUSED_PLAN])).output.content).toBe(ANSWER);
    const [unmet] = Object.values(ALL_THERE);
    expect((await turn([REFUSED_PLAN, unmet!])).output.content).toBe(ANSWER);
  });

  it.each(Object.entries(MISSING))("says it below in one sentence: %s", async (_name, result) => {
    const { output } = await turn([result]);
    expect(output.content).toBe(`${ANSWER}\n\n${HELPERS_ARE_MISSING}`);
  });

  it("says it also when a refused plan stood before the team", async () => {
    const { output } = await turn([REFUSED_PLAN, MISSING["one of them failed"]]);
    expect(output.content).toBe(`${ANSWER}\n\n${HELPERS_ARE_MISSING}`);
  });

  it("keeps the notice for a program that reads the chat as JSON", async () => {
    const { output } = await turn([MISSING["one of them failed"]], true);
    expect(String(output.content)).toMatch(/^_Verification notice/u);
  });
});

describe("an answer that is no such answer", () => {
  const notice = "_Verification notice — ..._";
  const run = (content: unknown, failedDelegations = 1) =>
    ({ content, metadata: { societyAnswerQualification: { notice, failedDelegations } } }) as never;
  const contentOf = (output: { readonly content: unknown }): unknown => output.content;

  it("stays the same object", () => {
    for (const output of [run(ANSWER), run(""), { content: ANSWER }, run([])])
      expect(withPlainTeamWords(output)).toBe(output);
  });

  it("says so as well when the runtime could not count all of it", () => {
    const societyAnswerQualification = { notice, failedDelegations: 0, enumerationTruncated: true };
    const output = { content: `${notice}\n\n${ANSWER}`, metadata: { societyAnswerQualification } };
    expect(withPlainTeamWords(output as never)).toMatchObject({
      content: `${ANSWER}\n\n${HELPERS_ARE_MISSING}`,
    });
  });

  it("loses the notice in parts as well, and says so when the results are not at hand", () => {
    const parts = [
      { type: "text", text: notice },
      { type: "text", text: ANSWER },
    ];
    expect(contentOf(withPlainTeamWords(run(parts, 0)))).toEqual([parts[1]]);
    expect(contentOf(withPlainTeamWords(run(parts)))).toEqual([
      parts[1],
      { type: "text", text: `\n\n${HELPERS_ARE_MISSING}` },
    ]);
  });
});
