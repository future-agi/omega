import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { createOmega, agent, type OmegaAppOptions, type OmegaAppRunOptions, type OmegaRunValue } from "./framework.js";
import { functionModel, scriptedModel, type ScriptedTurn } from "./testing/scripted-model.js";
import type { ContentPart, GuardrailOutcome, JsonObject, RunInput, RunOutput } from "./types.js";
import { createContextRotDetector } from "./context-rot.js";

function fixture(turns: readonly ScriptedTurn[], judge?: ScriptedTurn, options: Partial<OmegaAppOptions> = {}) {
  const models = turns.map((turn, i) => scriptedModel({ id: `model-${i}`, turns: [turn] }));
  const judgeModel = scriptedModel({ id: "judge-model", turns: [judge ?? '{"key":"blue"}'] });
  const voters = models.map((_, i) => `v${i}`);
  const app = createOmega({
    providers: [...models, judgeModel], autoTracing: false,
    agents: [...models.map((model, i) => ({ id: voters[i]!, name: voters[i]!, instructions: "Answer the task.", model: model.id, tools: [] })),
      { id: "judge", name: "Judge", instructions: "Select a tied candidate key.", model: judgeModel.id, tools: [] }],
    ...options
  });
  return { app, voters, models, judgeModel };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const schema: JsonObject = { type: "object", required: ["a", "b"], properties: {
  a: { type: "array", items: { type: "object" } }, b: { type: "number" }
}, additionalProperties: false };

describe("createMajorityVoting", () => {
  it("returns a majority with normalized keys and original answers in declaration order", async () => {
    const { app, voters, judgeModel } = fixture(["  HELLO \n world  ", "hello world", "other"]);
    const result = await core.createMajorityVoting({ app, voters, tieBreaker: "judge" }).run("Question");
    expect(result).toEqual({ winner: "  HELLO \n world  ", votes: [
      { agentId: "v0", answer: "  HELLO \n world  ", key: "hello world" },
      { agentId: "v1", answer: "hello world", key: "hello world" },
      { agentId: "v2", answer: "other", key: "other" }
    ], counts: { "hello world": 2, other: 1 }, failures: [], decidedBy: "majority" });
    expect(judgeModel.calls).toBe(0);
  });

  it("uses plurality when the unique leader has at most half of successful votes", async () => {
    const { app, voters } = fixture(["red", "blue", "RED", "green"]);
    expect(await core.createMajorityVoting({ app, voters }).run("Question")).toMatchObject({ winner: "red", decidedBy: "plurality", counts: { red: 2, blue: 1, green: 1 } });
  });

  it("starts all voters concurrently and does not use completion order to resolve ties", async () => {
    const entered = gate(), release = gate();
    let started = 0;
    const { app, voters } = fixture([0, 1, 2].map((i) => async () => {
      if (++started === 3) entered.resolve();
      if (i === 0) await release.promise;
      return `answer-${i}`;
    }));
    const pending = core.createMajorityVoting({ app, voters }).run("Question");
    try { await entered.promise; expect(started).toBe(3); } finally { release.resolve(); }
    expect(await pending).toMatchObject({ winner: "answer-0", decidedBy: "none" });
  });

  it("passes only tied candidates as JSON data to the tieBreaker and returns its selected original answer", async () => {
    const { app, voters, judgeModel } = fixture(["red", " BLUE ", "red", "blue", "green"]);
    const result = await core.createMajorityVoting({ app, voters, tieBreaker: "judge" }).run("Question");
    expect(result).toMatchObject({ winner: " BLUE ", decidedBy: "tieBreaker", counts: { red: 2, blue: 2, green: 1 } });
    expect(result.votes).toHaveLength(5);
    const data = JSON.parse(judgeModel.requests[0]!.messages.findLast((m) => m.role === "user")!.content as string);
    expect(data.task).toBe("Question");
    expect(data.candidates).toEqual([{ key: "red", answer: "red", count: 2 }, { key: "blue", answer: " BLUE ", count: 2 }]);
  });

  it("uses declaration order and decidedBy none for a tie without a tieBreaker", async () => {
    const { app, voters } = fixture(["z", "a"]);
    expect(await core.createMajorityVoting({ app, voters }).run("Question")).toMatchObject({ winner: "z", decidedBy: "none" });
  });

  it("rejects a judge selection outside the tied keys rather than inventing a winner", async () => {
    const { app, voters } = fixture(["red", "blue"], '{"key":"green"}');
    await expect(core.createMajorityVoting({ app, voters, tieBreaker: "judge" }).run("Question")).rejects.toThrow();
  });

  it("propagates tieBreaker failures", async () => {
    const failure = new Error("judge offline");
    const { app, voters } = fixture(["red", "blue"], failure);
    await expect(core.createMajorityVoting({ app, voters, tieBreaker: "judge" }).run("Question")).rejects.toThrow("judge offline");
  });

  it("uses runJson and canonical recursively sorted objects while preserving array order", async () => {
    const { app, voters } = fixture(['{"b":2,"a":[{"z":1,"x":2},{"v":3}]}', '{"a":[{"x":2,"z":1},{"v":3}],"b":2}', '{"a":[{"v":3},{"x":2,"z":1}],"b":2}']);
    const runJson = vi.spyOn(app, "runJson");
    const normalize = vi.fn(() => "ignored");
    const result = await core.createMajorityVoting({ app, voters, answerSchema: schema, normalize }).run("Question");
    expect(runJson).toHaveBeenCalledTimes(3);
    expect(normalize).not.toHaveBeenCalled();
    expect(result).toMatchObject({ winner: { b: 2, a: [{ z: 1, x: 2 }, { v: 3 }] }, decidedBy: "majority" });
    expect(result.votes.map((vote) => vote.key)).toEqual([
      '{"a":[{"x":2,"z":1},{"v":3}],"b":2}', '{"a":[{"x":2,"z":1},{"v":3}],"b":2}', '{"a":[{"v":3},{"x":2,"z":1}],"b":2}'
    ]);
  });

  it("returns the selected structured candidate on a judged tie", async () => {
    const key = '{"a":[],"b":2}';
    const { app, voters } = fixture(['{"a":[],"b":1}', '{"b":2,"a":[]}'], JSON.stringify({ key }));
    expect(await core.createMajorityVoting({ app, voters, answerSchema: schema, tieBreaker: "judge" }).run("Question"))
      .toMatchObject({ winner: { a: [], b: 2 }, decidedBy: "tieBreaker" });
  });

  it("overrides default text normalization", async () => {
    const { app, voters } = fixture(["Yes!", "Yes", "yes"]);
    const result = await core.createMajorityVoting({ app, voters, normalize: (text) => text.replace("!", "") }).run("Question");
    expect(result).toMatchObject({ winner: "Yes!", counts: { Yes: 2, yes: 1 }, decidedBy: "majority" });
  });

  it("counts special property names without prototype collisions", async () => {
    const { app, voters } = fixture(["__proto__", "__proto__", "constructor"]);
    const result = await core.createMajorityVoting({ app, voters }).run("Question");
    expect(result.counts["__proto__"]).toBe(2);
    expect(result.counts["constructor"]).toBe(1);
    expect(Object.getPrototypeOf(result.counts)).toBeNull();
  });

  it("records failed voters separately and uses successful votes as the majority denominator", async () => {
    const failure = new Error("offline");
    const { app, voters } = fixture([failure, "yes", "YES", "no", new Error("unavailable")]);
    const result = await core.createMajorityVoting({ app, voters }).run("Question");
    expect(result).toMatchObject({ winner: "yes", decidedBy: "majority", counts: { yes: 2, no: 1 } });
    expect(result.votes.map((vote) => vote.agentId)).toEqual(["v1", "v2", "v3"]);
    expect(result.failures).toEqual([{ agentId: "v0", error: failure }, { agentId: "v4", error: expect.any(Error) }]);
  });

  it("throws a typed all-failed error with every failure and never invokes the judge", async () => {
    const { app, voters, judgeModel } = fixture([new Error("a"), new Error("b")]);
    const error = await core.createMajorityVoting({ app, voters, tieBreaker: "judge" }).run("Question").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(core.OmegaMajorityVotingAllFailedError);
    expect(error).toMatchObject({ failures: [{ agentId: "v0", error: expect.any(Error) }, { agentId: "v1", error: expect.any(Error) }] });
    expect(judgeModel.calls).toBe(0);
  });

  it("excludes schema-invalid voters instead of counting their raw text", async () => {
    const { app, voters } = fixture(['{"a":[],"b":1}', '{"wrong":true}']);
    const result = await core.createMajorityVoting({ app, voters, answerSchema: schema }).run("Question");
    expect(result).toMatchObject({ winner: { a: [], b: 1 }, decidedBy: "majority" });
    expect(result.votes).toHaveLength(1);
    expect(result.failures).toHaveLength(1);
  });

  it.each([0, 33])("rejects %i voters before calling a model", (count) => {
    const { app, models } = fixture(["yes"]);
    expect(() => core.createMajorityVoting({ app, voters: Array.from({ length: count }, () => "v0") })).toThrow(RangeError);
    expect(models[0]!.calls).toBe(0);
  });

  it.each([1, 32])("accepts the %i-voter boundary", async (count) => {
    const { app, voters } = fixture(Array.from({ length: count }, () => "yes"));
    const result = await core.createMajorityVoting({ app, voters }).run("Question");
    expect(result).toMatchObject({ winner: "yes", decidedBy: "majority", counts: { yes: count } });
    expect(result.votes).toHaveLength(count);
  });

  it("captures configuration before the caller mutates its voter list", async () => {
    const { app, voters } = fixture(["yes"]);
    const voting = core.createMajorityVoting({ app, voters });
    voters.length = 0;
    expect((await voting.run("Question")).winner).toBe("yes");
  });

  it.each([false, true])("preserves task and option tenancy and ordinary run hooks including judge (structured=%s)", async (structured) => {
    const { app, voters } = fixture(structured ? ['"red"', '"blue"'] : ["red", "blue"], JSON.stringify({ key: structured ? '"blue"' : "blue" }));
    const run = vi.spyOn(app.runtime, "run");
    const onModelResponse = vi.fn();
    const signal = new AbortController().signal;
    const task = Object.create({ input: "Question", history: [], userId: "task-user", orgId: "task-org", workspaceId: "task-workspace", sessionId: "task-session" }) as RunInput;
    const options = new Proxy(Object.create({ orgId: "option-org", signal, onModelResponse }), {}) as OmegaAppRunOptions;
    const voting = core.createMajorityVoting({ app, voters, tieBreaker: "judge", ...(structured ? { answerSchema: { type: "string" } } : {}) });
    expect((await voting.run(task, options)).decidedBy).toBe("tieBreaker");
    expect(run).toHaveBeenCalledTimes(3);
    for (const [, input] of run.mock.calls) {
      expect(input).toMatchObject({ userId: "task-user", orgId: "option-org", workspaceId: "task-workspace", sessionId: "task-session", signal });
    }
    expect(onModelResponse).toHaveBeenCalledTimes(3);
  });

  for (const holder of ["task", "options"] as const) {
    it.each(["userId", "orgId", "workspaceId"] as const)(`rejects trap-only ${holder} tenancy %s before voters or judge run`, async (field) => {
      const { app, voters, models, judgeModel } = fixture(["red", "blue"]);
      const proxy = new Proxy(holder === "task" ? { input: "Question" } : {}, { get(target, key, receiver) { return key === field ? "trap-tenant" : Reflect.get(target, key, receiver); } });
      const voting = core.createMajorityVoting({ app, voters, tieBreaker: "judge" });
      await expect(voting.run(holder === "task" ? proxy as RunInput : "Question", holder === "options" ? proxy as OmegaAppRunOptions : { [field]: "override" }))
        .rejects.toThrow(new RegExp(field));
      expect(models.map((model) => model.calls)).toEqual([0, 0]);
      expect(judgeModel.calls).toBe(0);
    });
  }

  it("reads configuration, task input and non-tenancy options through descriptors, not get traps", async () => {
    const { app, voters, models } = fixture(["yes"]);
    const config = new Proxy({ app, voters }, { get() { throw new Error("configuration trap read"); } });
    const task = new Proxy({ input: "Question", orgId: "org" }, { get(target, key, receiver) { return key === "input" ? "forged" : Reflect.get(target, key, receiver); } });
    const options = new Proxy({ model: models[0]!.id }, { get(target, key, receiver) { return key === "model" ? "unregistered" : Reflect.get(target, key, receiver); } });
    await core.createMajorityVoting(config).run(task as OmegaRunValue, options);
    expect(models[0]!.requests[0]!.messages.findLast((m) => m.role === "user")!.content).toBe("Question");
  });

  it("retains app guardrail checks for voters and excludes blocked replies", async () => {
    const model = scriptedModel({ turns: ["must not run"] });
    const app = createOmega({ providers: [model], autoTracing: false, agents: [agent({ id: "guarded", name: "Guarded", instructions: "Answer.", model: model.id,
      guardrails: [{ id: "block", description: "Blocked", severity: "block", stages: ["input"], check: () => ({ passed: false }) }]
    })] });
    await expect(core.createMajorityVoting({ app, voters: ["guarded"] }).run("Question")).rejects.toBeInstanceOf(core.OmegaMajorityVotingAllFailedError);
    expect(model.calls).toBe(0);
  });

  it.each([false, true])("isolates voter indices and judge journal epochs, with stable replay (app default=%s)", async (appDefault) => {
    const store = new core.InMemoryOmegaDurableTaskJournalStore();
    const journal = Object.create({ store, runId: "voting-run", epochId: "host-epoch" });
    const finished = [gate(), gate(), gate()];
    let voterStarts = 0;
    const executed: string[] = [];
    const probe = core.tool({ name: "probe", description: "Return this agent's identity.", annotations: { readOnly: true },
      execute: (_input, context) => {
        executed.push(context.agent.id);
        return { agentId: context.agent.id, execution: executed.length };
      }
    });
    const models = ["v0", "v1", "judge"].map((id) => functionModel({ id: `${id}-model`, respond: async (request) => {
      const toolResult = request.messages.find((message) => message.role === "tool");
      if (toolResult === undefined) {
        if (id !== "judge") {
          const slot = voterStarts++ % 3;
          if (slot > 0) await finished[slot - 1]!.promise;
        }
        return { content: "", toolCalls: [{ id: "same-call", name: "probe", arguments: {} }] };
      }
      const result = JSON.parse(toolResult.content as string) as { agentId: string; execution: number };
      // Every model sees its own tool result, not another agent's memoized result.
      expect(result).toMatchObject({ agentId: id });
      if (id === "judge") {
        expect(result.execution).toBe(4);
        return '{"key":"v1-3"}';
      }
      return `${result.agentId}-${result.execution}`;
    } }));
    const app = createOmega({ providers: models, tools: [probe], autoTracing: false,
      agents: models.map((model, index) => ({ id: ["v0", "v1", "judge"][index]!, name: "Voter", instructions: "Probe then answer.", model: model.id, tools: ["probe"] })),
      ...(appDefault ? { journal } : {})
    });
    const run = app.run.bind(app);
    let runStarts = 0;
    vi.spyOn(app, "run").mockImplementation(async (...args: Parameters<typeof app.run>) => {
      const slot = runStarts++ % 3;
      try { return await run(...args); } finally { finished[slot]!.resolve(); }
    });
    const voting = core.createMajorityVoting({ app, voters: ["v0", "v0", "v1"], tieBreaker: "judge" });
    const options: OmegaAppRunOptions = { history: [], sessionId: "session", orgId: "org", userId: "user", workspaceId: "workspace",
      ...(appDefault ? {} : { journal }) };
    const first = await voting.run("Question", options).catch((error: unknown) => {
      if (error instanceof core.OmegaMajorityVotingAllFailedError) throw error.failures[0]!.error;
      throw error;
    });
    expect(first.votes.map((vote) => vote.answer)).toEqual(["v0-1", "v0-2", "v1-3"]);
    expect(first).toMatchObject({ winner: "v1-3", decidedBy: "tieBreaker", failures: [] });
    expect(await voting.run("Question", options)).toEqual(first);
    expect(executed).toEqual(["v0", "v0", "v1", "judge"]);
    const records = await store.list({ taskId: "voting-run", status: "succeeded" });
    expect(records).toHaveLength(4);
    expect(new Set(records.map((record) => record.epochId)).size).toBe(4);
    for (const record of records) {
      expect(JSON.parse(record.epochId).slice(0, 2)).toEqual(["omega-majority-voting-journal/v1", "host-epoch"]);
      expect(record.metadata?.tenancy).toEqual({ orgId: "org", ownerId: "user", workspaceId: "workspace", sessionId: "session" });
    }
  });

  it.each([
    { content: "partial", handoff: { toAgentId: "v1", reason: "Continue" } },
    { content: "partial", raw: { stopReason: "length" } },
    { content: "withheld", decline: { kind: "classifier_refusal", providerReason: "refusal" } },
    { content: "", decline: { kind: "content_blocked", providerReason: "SAFETY" } },
    { content: "   " }
  ] satisfies ScriptedTurn[])("excludes non-final or empty text replies (%j)", async (turn) => {
    const { app, voters } = fixture([turn, "complete"]);
    const result = await core.createMajorityVoting({ app, voters }).run("Question");
    expect(result).toMatchObject({ winner: "complete", counts: { complete: 1 }, decidedBy: "majority" });
    expect(result.votes).toHaveLength(1);
    expect(result.failures).toEqual([{ agentId: "v0", error: expect.any(Error) }]);
  });

  it.each(["handoff", "outputTruncation", "decline", "metadata"] as const)("reads non-final %s through descriptors rather than get traps", async (marker) => {
    const { app, voters } = fixture(["partial", "complete"]);
    const original = app.run.bind(app);
    vi.spyOn(app, "run").mockImplementation(async (...args: Parameters<typeof app.run>) => {
      const output = await original(...args);
      if (output.agentId !== "v0") return output;
      const fields = { ...output, [marker]: marker === "metadata" ? { outputTruncation: { reason: "output_limit" } } : {} };
      return new Proxy(fields, { get(target, key, receiver) { return key === marker ? undefined : Reflect.get(target, key, receiver); } }) as RunOutput;
    });
    const result = await core.createMajorityVoting({ app, voters }).run("Question");
    expect(result.votes.map((vote) => vote.agentId)).toEqual(["v1"]);
    expect(result.failures).toHaveLength(1);
  });

  // review #3011 (P2): policy-halt lists are read by own index, never through receipt-supplied methods.
  it.each(["some", "find"] as const)("excludes a vote whose halting signal list shadows %s", async (method) => {
    const { app, voters } = fixture(["red", "blue"]);
    const original = app.run.bind(app);
    vi.spyOn(app, "run").mockImplementation(async (...args: Parameters<typeof app.run>) => {
      const output = await original(...args);
      if (output.agentId !== "v0") return output;
      const signals = [{ protocol: "omega-reliability-policy/v0", toolCallId: "call", toolName: "probe", turn: 1, disposition: "fail_fast", error: "tool failed" }];
      Object.defineProperty(signals, method, { value: () => (method === "some" ? false : undefined) });
      return { ...output, reliabilitySignals: signals } as RunOutput;
    });
    const result = await core.createMajorityVoting({ app, voters }).run("Question");
    expect(result.votes.map((vote) => vote.agentId)).toEqual(["v1"]);
    expect(result.failures).toHaveLength(1);
  });

  // review #3149 (P2) / #3317 (P3): a valid dense runtime receipt with many nonhalting entries is not refused by a
  // fixed ceiling, and a late blocking entry in a large list is still found (the list is scanned, not accepted wholesale).
  it.each([
    { label: "only advisory entries", blockedAt: undefined, counted: ["v0", "v1"] },
    { label: "a blocking entry after them", blockedAt: 4098, counted: ["v1"] }
  ])("reads a dense guardrail list with more than 4096 entries: $label", async ({ blockedAt, counted }) => {
    const { app, voters } = fixture(["red", "blue"]);
    const original = app.run.bind(app);
    vi.spyOn(app, "run").mockImplementation(async (...args: Parameters<typeof app.run>) => {
      const output = await original(...args);
      if (output.agentId !== "v0") return output;
      const guardrails: GuardrailOutcome[] = Array.from({ length: 4098 }, (_, index) => ({
        guardrailId: `g${index}`, stage: "output", severity: "warn", action: "flagged", reason: "advisory"
      }));
      if (blockedAt !== undefined) guardrails.push({ guardrailId: `g${blockedAt}`, stage: "output", severity: "block", action: "blocked", reason: "late block" });
      return { ...output, guardrails };
    });
    const result = await core.createMajorityVoting({ app, voters }).run("Question");
    expect(result.votes.map((vote) => vote.agentId).sort()).toEqual(counted);
    expect(result.failures).toHaveLength(2 - counted.length);
  });

  // review #3317 (P2): a Proxy list is outside the receipt contract. Its reported length must not schedule a scan,
  // so the vote is excluded before any index is read.
  it("excludes a vote whose policy list is a Proxy reporting a huge length, without reading an index", async () => {
    const { app, voters } = fixture(["red", "blue"]);
    const original = app.run.bind(app);
    let indexReads = 0;
    vi.spyOn(app, "run").mockImplementation(async (...args: Parameters<typeof app.run>) => {
      const output = await original(...args);
      if (output.agentId !== "v0") return output;
      const target: unknown[] = [];
      target.length = 2 ** 32 - 1;
      const signals = new Proxy(target, {
        getOwnPropertyDescriptor(list, key) {
          if (key === "length") return Reflect.getOwnPropertyDescriptor(list, key);
          indexReads += 1;
          if (indexReads > 10_000) throw new Error("unbounded policy-list scan");
          return { value: { disposition: "forgiving" }, writable: true, enumerable: true, configurable: true };
        }
      });
      return { ...output, reliabilitySignals: signals } as RunOutput;
    });
    const result = await core.createMajorityVoting({ app, voters }).run("Question");
    expect(indexReads).toBe(0);
    expect(result.votes.map((vote) => vote.agentId)).toEqual(["v1"]);
    expect(result.failures).toHaveLength(1);
  });

  // review #3317 (P3): an accessor slot fails closed even while Object.prototype holds a `value` field, which
  // an `in` check on the returned descriptor would take as a data descriptor.
  it.each(["own accessor", "own accessor with inherited Object.prototype.value"] as const)("excludes a vote whose policy list slot is an %s", async (variant) => {
    const { app, voters } = fixture(["red", "blue"]);
    const original = app.run.bind(app);
    let getterReads = 0, accessorReturned = false;
    vi.spyOn(app, "run").mockImplementation(async (...args: Parameters<typeof app.run>) => {
      const output = await original(...args);
      if (output.agentId !== "v0") return output;
      const signals: unknown[] = [];
      // A null-prototype descriptor: under the pollution an ordinary one would inherit `value` and make
      // defineProperty throw before the vote ever reads the receipt (review #3393).
      Object.defineProperty(signals, 0, Object.assign(Object.create(null) as PropertyDescriptor, {
        enumerable: true, configurable: true, get: () => { getterReads += 1; return { disposition: "forgiving" }; }
      }));
      accessorReturned = true;
      return { ...output, reliabilitySignals: signals } as RunOutput;
    });
    const prototypeValue = Object.getOwnPropertyDescriptor(Object.prototype, "value");
    if (variant !== "own accessor") Object.defineProperty(Object.prototype, "value", { value: { disposition: "forgiving" }, configurable: true, writable: true });
    let outcome: Awaited<ReturnType<ReturnType<typeof core.createMajorityVoting>["run"]>> | undefined;
    try {
      outcome = await core.createMajorityVoting({ app, voters }).run("Question");
    } finally {
      if (prototypeValue === undefined) delete (Object.prototype as Record<string, unknown>).value;
      else Object.defineProperty(Object.prototype, "value", prototypeValue);
    }
    // Assert only after Object.prototype is clean again: vitest's expect itself builds property descriptors.
    expect(getterReads).toBe(0);
    expect(accessorReturned).toBe(true);
    expect(outcome!.failures.map((failure) => failure.agentId)).toEqual(["v0"]);
    expect(outcome!.votes.map((vote) => vote.agentId)).toEqual(["v1"]);
    expect(outcome!.failures).toHaveLength(1);
  });

  // review #3136 (P2 + P3): untrusted list lengths and non-own slots fail closed.
  it.each(["huge length", "sparse inherited slot"] as const)("excludes a vote whose policy list has a %s", async (shape) => {
    const { app, voters } = fixture(["red", "blue"]);
    const original = app.run.bind(app);
    vi.spyOn(app, "run").mockImplementation(async (...args: Parameters<typeof app.run>) => {
      const output = await original(...args);
      if (output.agentId !== "v0") return output;
      const signals: unknown[] = [];
      if (shape === "huge length") Object.defineProperty(signals, "length", { value: 2 ** 32 - 1 });
      else { signals.length = 1; Object.setPrototypeOf(signals, Object.assign(Object.create(Array.prototype), { 0: { disposition: "forgiving" } })); }
      return { ...output, reliabilitySignals: signals } as RunOutput;
    });
    const result = await core.createMajorityVoting({ app, voters }).run("Question");
    expect(result.votes.map((vote) => vote.agentId)).toEqual(["v1"]);
    expect(result.failures).toHaveLength(1);
  });

  for (const path of ["text", "json", "judge"] as const) {
    it.each([
      { label: "fail_fast", halted: true, signals: { reliabilitySignals: [{
        protocol: "omega-reliability-policy/v0", toolCallId: "call", toolName: "probe", turn: 1,
        disposition: "fail_fast", error: "tool failed"
      }] } },
      ...(["pause", "halt_needs_review", "continue_logged"] as const).map((disposition) => ({
        label: disposition, halted: disposition !== "continue_logged", signals: { contextRot: [{
          protocol: "omega-context-rot-signal/v0" as const, kind: "empty_result_consumed" as const,
          toolCallId: "call", toolName: "probe", turn: 1, disposition, detail: "empty result"
        }] }
      })),
      { label: "forgiving", halted: false, signals: { reliabilitySignals: [{
        protocol: "omega-reliability-policy/v0", toolCallId: "call", toolName: "probe", turn: 1,
        disposition: "forgiving", error: "recovered tool failure"
      }] } }
    ] satisfies { label: string; halted: boolean; signals: Partial<RunOutput> }[])(`handles $label policy disposition on ${path}`, async ({ signals, halted }) => {
      const structured = path === "json";
      const { app, voters } = fixture(structured ? ['"red"', '"blue"'] : ["red", "blue"]);
      // Hide both signal holders and dispositions from ordinary property reads.
      const mark = (output: RunOutput): RunOutput => {
        if (output.agentId !== (path === "judge" ? "judge" : "v0")) return output;
        const fields = Object.fromEntries(Object.entries(signals).map(([key, entries]) => [key,
          entries.map((entry) => new Proxy(entry, { get(target, field, receiver) {
            return field === "disposition" ? undefined : Reflect.get(target, field, receiver);
          } }))
        ]));
        return new Proxy({ ...output, ...fields }, { get(target, field, receiver) {
          return field === "reliabilitySignals" || field === "contextRot" ? undefined : Reflect.get(target, field, receiver);
        } });
      };
      if (path === "text") {
        const run = app.run.bind(app);
        vi.spyOn(app, "run").mockImplementation(async (...args: Parameters<typeof app.run>) => mark(await run(...args)));
      } else {
        const runJson = app.runJson.bind(app);
        vi.spyOn(app, "runJson").mockImplementation(async (...args: Parameters<typeof app.runJson>) => {
          const result = await runJson(...args);
          return { ...result, run: mark(result.run) };
        });
      }
      const pending = core.createMajorityVoting({ app, voters,
        ...(structured ? { answerSchema: { type: "string" } } : {}),
        ...(path === "judge" ? { tieBreaker: "judge" } : {})
      }).run("Question");
      if (path === "judge" && halted) {
        await expect(pending).rejects.toThrow(/final answer/);
      } else {
        const result = await pending;
        expect(result.winner).toBe(halted || path === "judge" ? "blue" : "red");
        expect(result.votes.map((vote) => vote.agentId)).toEqual(halted ? ["v1"] : voters);
        expect(result.failures).toEqual(halted ? [{ agentId: "v0", error: expect.any(TypeError) }] : []);
        expect(result.counts).toEqual(halted ? { [structured ? '"blue"' : "blue"]: 1 }
          : { [structured ? '"red"' : "red"]: 1, [structured ? '"blue"' : "blue"]: 1 });
      }
    });
  }

  // Real runtime exits, before runJson's repair boundary: a valid second response must stay unused.
  for (const disposition of ["fail_fast", "pause", "halt_needs_review", "malformed"] as const) {
    for (const path of ["exclude", "all-fail", "judge"] as const) {
      it(`does not repair ${disposition} structured output (${path})`, async () => {
        const target = path === "judge" ? "judge" : "v0";
        const model = scriptedModel({ id: "first-run-only", turns: [
          disposition === "malformed" ? "Not JSON." : { content: "Calling the probe.",
            toolCalls: [{ id: "probe-call", name: "probe", arguments: {} }] },
          path === "judge" ? '{"key":"blue"}' : '"red"'
        ] });
        const probe = vi.fn(() => {
          if (disposition === "fail_fast") throw new Error("expected probe failure");
          return "";
        });
        const { app, judgeModel } = fixture(path === "judge" ? ["red", "blue"] : ['"red"', '"blue"'], undefined, {
          ...(disposition === "pause" || disposition === "halt_needs_review"
            ? { rotDetector: createContextRotDetector({ interactive: disposition === "pause" }) } : {}),
          tools: [core.tool({ name: "probe", description: "Local empty or failing probe.",
            inputSchema: { type: "object", properties: {} }, execute: probe })]
        });
        app.runtime.providers.register(model);
        app.registerAgent({ id: target, name: target, instructions: "Answer.", model: model.id,
          tools: ["probe"], sandbox: { mode: "none" },
          ...(disposition === "fail_fast" ? { reliabilityPolicy: { default: "fail_fast" } } : {}) });
        // Observe, do not replace, the actual pre-repair runtime result.
        const run = vi.spyOn(app.runtime, "run");
        const pending = core.createMajorityVoting({ app,
          voters: path === "all-fail" ? ["v0"] : ["v0", "v1"], tieBreaker: "judge",
          ...(path === "judge" ? {} : { answerSchema: { type: "string" } })
        }).run("Question");
        let failure: unknown;
        if (path === "exclude") {
          const result = await pending;
          expect(result.votes.map((vote) => vote.agentId)).toEqual(["v1"]);
          expect(result.counts).toEqual({ '"blue"': 1 });
          expect(result.winner).toBe("blue");
          expect(result.failures).toHaveLength(1);
          failure = result.failures[0]!.error;
        } else {
          const error = await pending.catch((error: unknown) => error);
          if (path === "all-fail") {
            expect(error).toBeInstanceOf(core.OmegaMajorityVotingAllFailedError);
            const failures = (error as core.OmegaMajorityVotingAllFailedError).failures;
            expect(failures).toHaveLength(1);
            failure = failures[0]!.error;
          } else failure = error;
        }
        expect(failure).toMatchObject({ name: "OmegaStructuredOutputError", repairs: 0 });
        expect(model.calls).toBe(1);
        expect(probe).toHaveBeenCalledTimes(disposition === "malformed" ? 0 : 1);
        expect(judgeModel.calls).toBe(0);
        const outputs = await Promise.all(run.mock.results.map((result) => result.value as Promise<RunOutput>));
        const output = outputs.find((output) => output.agentId === target)!;
        expect(output.content).toBe(disposition === "malformed" ? "Not JSON." : "Calling the probe.");
        if (disposition === "fail_fast") expect(output.reliabilitySignals).toEqual([
          expect.objectContaining({ disposition: "fail_fast" })
        ]);
        else if (disposition !== "malformed") expect(output.contextRot).toEqual([
          expect.objectContaining({ disposition })
        ]);
        else {
          expect(output.reliabilitySignals ?? []).toEqual([]);
          expect(output.contextRot ?? []).toEqual([]);
        }
      });
    }
  }

  it("accepts valid first-run structured voters and judge without extra model calls", async () => {
    const { app, voters, models, judgeModel } = fixture(['"red"', '"blue"'], '{"key":"\\"blue\\""}');
    const result = await core.createMajorityVoting({ app, voters, answerSchema: { type: "string" }, tieBreaker: "judge" }).run("Question");
    expect(result).toMatchObject({ winner: "blue", decidedBy: "tieBreaker", failures: [] });
    expect([...models, judgeModel].map((model) => model.calls)).toEqual([1, 1, 1]);
  });

  it("leaves ordinary app.runJson default repair enabled outside voting", async () => {
    const model = scriptedModel({ id: "ordinary-repair", turns: ["Not JSON.", '"valid"'] });
    const app = createOmega({ autoTracing: false, providers: [model],
      agents: [{ id: "ordinary", name: "Ordinary", instructions: "Answer.", model: model.id, tools: [] }] });
    expect(await app.runJson("ordinary", "Question", { output: { schema: { type: "string" } } }))
      .toMatchObject({ json: "valid", repairs: 1 });
    expect(model.calls).toBe(2);
  });

  for (const structured of [false, true]) {
    it.each(["pendingToolTurn", "receiptCarry", "handoffResume"] as const)(`rejects defined %s before any child launch (structured=${structured})`, async (field) => {
      const { app, models, judgeModel } = fixture(["unused"]);
      const run = vi.spyOn(app, "run"), runJson = vi.spyOn(app, "runJson");
      const checkpoint: OmegaAppRunOptions = {
        pendingToolTurn: { index: 1, messages: [{ role: "assistant", content: "Calling.",
          toolCalls: [{ id: "call", name: "write", arguments: {} }] }] },
        receiptCarry: { protocol: "omega-society-receipt-carry/v0", messages: [], droppedReceiptBearing: false },
        handoffResume: { chain: ["original-agent"] }
      };
      const voting = core.createMajorityVoting({ app, voters: ["v0", "v0"], tieBreaker: "judge",
        ...(structured ? { answerSchema: { type: "string" } } : {}) });
      // Defined null is unsupported too. A class-style getter and hiding proxy must not bypass validation.
      for (const value of [checkpoint[field], null]) {
        const options = new Proxy(Object.create({ get [field]() { return value; } }), {
          get() { return undefined; }
        }) as OmegaAppRunOptions;
        const error = await voting.run("Question", options).catch((error: unknown) => error);
        expect(run).not.toHaveBeenCalled();
        expect(runJson).not.toHaveBeenCalled();
        expect(error).toBeInstanceOf(TypeError);
        expect((error as Error).message).toMatch(new RegExp(field));
      }
      expect(models[0]!.calls).toBe(0);
      expect(judgeModel.calls).toBe(0);
    });

    it(`omits undefined run-scoped resume options from every child (structured=${structured})`, async () => {
      const { app, voters } = fixture(structured ? ['"red"', '"blue"'] : ["red", "blue"],
        JSON.stringify({ key: structured ? '"blue"' : "blue" }));
      const run = vi.spyOn(app, "run"), runJson = vi.spyOn(app, "runJson");
      await core.createMajorityVoting({ app, voters, tieBreaker: "judge",
        ...(structured ? { answerSchema: { type: "string" } } : {})
      }).run("Question", { pendingToolTurn: undefined, receiptCarry: undefined, handoffResume: undefined });
      for (const [, , options] of [...run.mock.calls, ...runJson.mock.calls]) {
        expect(Object.hasOwn(options!, "pendingToolTurn")).toBe(false);
        expect(Object.hasOwn(options!, "receiptCarry")).toBe(false);
        expect(Object.hasOwn(options!, "handoffResume")).toBe(false);
      }
    });
  }

  it.each([false, true])("rejects implicit session history before any child runs (structured=%s)", async (structured) => {
    const store = new core.InMemoryThreadStore();
    await store.append("shared", [{ role: "user", content: "Original history" }]);
    const load = vi.spyOn(store, "load"), append = vi.spyOn(store, "append");
    const { app, voters, models, judgeModel } = fixture(["red", "blue"], undefined, { threadStore: store });
    const voting = core.createMajorityVoting({ app, voters, tieBreaker: "judge", ...(structured ? { answerSchema: { type: "string" } } : {}) });
    await expect(voting.run({ input: "Question", sessionId: "shared" })).rejects.toThrow(/explicit pre-vote history/);
    await expect(voting.run("Question", { sessionId: "shared" })).rejects.toThrow(/explicit pre-vote history/);
    expect(load).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(models.map((model) => model.calls)).toEqual([0, 0]);
    expect(judgeModel.calls).toBe(0);
  });

  it.each([false, true])("uses one explicit pre-vote history for voters and judge despite session writes (structured=%s)", async (structured) => {
    const store = new core.InMemoryThreadStore();
    const prior: RunInput["history"] = [{ role: "user", content: "Original history" }];
    await store.append("shared", prior);
    const history = await store.load("shared");
    const { app, voters, models, judgeModel } = fixture(structured ? ['"red"', '"blue"', '"green"'] : ["red", "blue", "green"],
      JSON.stringify({ key: structured ? '"blue"' : "blue" }), { threadStore: store });
    const voting = core.createMajorityVoting({ app, voters, tieBreaker: "judge", ...(structured ? { answerSchema: { type: "string" } } : {}) });
    const pending = voting.run({ input: "Question", history: [{ role: "user", content: "overridden" }] }, { sessionId: "shared", history });
    history[0] = { role: "user", content: "Mutated caller history" };
    expect((await pending).decidedBy).toBe("tieBreaker");
    for (const model of [...models, judgeModel]) {
      expect(model.requests[0]!.messages.filter((message) => message.role !== "system").slice(0, -1)).toEqual(prior);
    }
    expect(await store.load("shared")).toHaveLength(9); // Original turn plus each ordinary child's append.
  });

  it("accepts content-part tasks with absent optional values in the judge's JSON turn", async () => {
    const { app, voters, judgeModel } = fixture(["red", "blue"]);
    const part = { type: "text", text: "Question", mimeType: undefined } as unknown as ContentPart;
    await core.createMajorityVoting({ app, voters, tieBreaker: "judge" }).run([part]);
    const data = JSON.parse(judgeModel.requests[0]!.messages.findLast((message) => message.role === "user")!.content as string);
    expect(data.task).toEqual([{ type: "text", text: "Question" }]);
  });

  it("serializes judge task data with JSON omission/null semantics without calling toJSON or get traps", async () => {
    const { app, voters, judgeModel } = fixture(["red", "blue"]);
    // Stub only the voters so this test isolates the judge serializer from other runtime serializers.
    vi.spyOn(app, "run").mockResolvedValueOnce({ content: "red" } as RunOutput).mockResolvedValueOnce({ content: "blue" } as RunOutput);
    const toJSON = vi.fn(() => { throw new Error("must not serialize through a hook"); });
    const part = new Proxy(Object.assign(Object.create({ toJSON }), {
      type: "text", text: "Question", mimeType: undefined, callback: () => {}, symbol: Symbol("ignored"),
      extra: [undefined, () => {}, Symbol("slot"), , "kept"]
    }), { get(target, key, receiver) { return key === "text" ? "forged" : Reflect.get(target, key, receiver); } });
    await core.createMajorityVoting({ app, voters, tieBreaker: "judge" }).run([part] as ContentPart[]);
    const data = JSON.parse(judgeModel.requests[0]!.messages.findLast((message) => message.role === "user")!.content as string);
    expect(data.task).toEqual([{ type: "text", text: "Question", extra: [null, null, null, null, "kept"] }]);
    expect(toJSON).not.toHaveBeenCalled();
  });

  it("filters non-text parts before joining, including with identity normalization", async () => {
    const text = { type: "text", text: "yes" } as const;
    const image = { type: "image", url: "https://example.invalid/image.png" } as const;
    const { app, voters } = fixture([{ content: [image, text, image] }, "yes", { content: [text, image, text] }]);
    const result = await core.createMajorityVoting({ app, voters, normalize: (answer) => answer }).run("Question");
    expect(result.votes.map((vote) => vote.key)).toEqual(["yes", "yes", "yes\nyes"]);
    expect(result).toMatchObject({ winner: "yes", decidedBy: "majority", counts: { yes: 2, "yes\nyes": 1 } });
  });

  it("snapshots supported class fields and safety options without evaluating unrelated getters", async () => {
    const { app, voters, models } = fixture(["yes"]);
    const onSelectedToolPlan = vi.fn();
    const onToolApprovalPending = vi.fn();
    const completionContract: NonNullable<OmegaAppRunOptions["completionContract"]> = { maxContinuations: 0, requiredOutputs: [], checkClaimedFiles: false };
    const options = new class {
      get model() { return models[0]!.id; }
      get maxToolCalls() { return 1; }
      get completionContract() { return completionContract; }
      get onSelectedToolPlan() { return onSelectedToolPlan; }
      get onToolApprovalPending() { return onToolApprovalPending; }
      get irrelevant() { throw new Error("not a supported option"); }
    }();
    const task = new class {
      get input() { return "Question"; }
      get metadata() { return { kept: true }; }
      get irrelevant() { throw new Error("not a supported input"); }
    }();
    const run = vi.spyOn(app.runtime, "run");
    expect((await core.createMajorityVoting({ app, voters }).run(task, options)).winner).toBe("yes");
    expect(run.mock.calls[0]![1]).toMatchObject({ input: "Question", metadata: { kept: true } });
    expect(run.mock.calls[0]![2]).toMatchObject({ model: models[0]!.id, maxToolCalls: 1, completionContract, onSelectedToolPlan, onToolApprovalPending });
  });

  it("retains the judge's registered guardrails", async () => {
    const { app, voters, judgeModel } = fixture(["red", "blue"]);
    app.registerAgent(agent({ id: "judge", name: "Judge", instructions: "Select.", model: judgeModel.id,
      guardrails: [{ id: "block-judge", description: "Blocked", severity: "block", stages: ["input"], check: () => ({ passed: false }) }]
    }));
    await expect(core.createMajorityVoting({ app, voters, tieBreaker: "judge" }).run("Question")).rejects.toThrow(/block-judge/);
    expect(judgeModel.calls).toBe(0);
  });
});
