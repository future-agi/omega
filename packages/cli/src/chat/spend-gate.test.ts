import { describe, expect, it, vi } from "vitest";
import {
  createRetryingModelProvider,
  ModelProviderHttpError,
  withRefusedRetry,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { SocietySpendBudgetError } from "../society/society-usage-ledger.js";
import { withSocietyModelRetry } from "../society/society-model-retry.js";
import { runSocietyChatTurn } from "../society/society-turn.js";
import { ChatHardBudgetExceededError, createChatHardBudgetController } from "./hard-budget.js";
import { createModelCallMeter } from "./model-call-meter.js";
import { createChatSpendGate, type ChatSpendGate } from "./spend-gate.js";
import { createChatSessionSpend } from "./turn-cost.js";

const INPUT_TOKENS = 1_000;
const OUTPUT_TOKENS = 200;
const CALL_TOKENS = INPUT_TOKENS + OUTPUT_TOKENS;
/** gpt-4o's list price for one such call: $2.50 and $10 a million tokens. */
const CALL_USD = (INPUT_TOKENS * 2.5 + OUTPUT_TOKENS * 10) / 1e6;

/** A model whose calls stay open until the test settles them. */
function manualModel(id = "openai:gpt-4o") {
  const open: Array<{
    readonly name: string;
    readonly answer: () => void;
    readonly fail: (error: Error) => void;
  }> = [];
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    generate(request: ModelRequest) {
      return new Promise<ModelResponse>((resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(request.signal!.reason as Error));
        open.push({
          name: request.agent.name,
          answer: () =>
            resolve({
              content: "done",
              usage: { inputTokens: INPUT_TOKENS, outputTokens: OUTPUT_TOKENS },
            } as ModelResponse),
          fail: reject,
        });
      });
    },
  };
  return { provider, open, names: () => open.map((call) => call.name) };
}

const request = (name: string, extra: Partial<ModelRequest> = {}): ModelRequest =>
  ({
    agent: { id: name, name, instructions: "", model: "gpt-4o" },
    messages: [{ role: "user", content: "x".repeat(INPUT_TOKENS * 4 - 40) }],
    tools: [],
    modalities: ["text"],
    ...extra,
  }) as unknown as ModelRequest;

/** A chat's meter with the given budgets, and `call`, which records how each call ended. */
function chat(
  budgets: { tokenBudget?: number; costBudgetUsd?: number; maxBudgetUsd?: number },
  model = manualModel(),
  modelId = "gpt-4o",
) {
  const getContext = () => ({ providerId: model.provider.id, model: modelId });
  const hardBudget =
    budgets.maxBudgetUsd === undefined
      ? undefined
      : createChatHardBudgetController({ budgetUsd: budgets.maxBudgetUsd, getContext });
  const billed = { totalTokens: 0, totalCostUsd: 0 };
  const gate: ChatSpendGate | undefined = createChatSpendGate({
    ...budgets,
    hardBudget,
    billed: () => billed,
  });
  const provider = createModelCallMeter({
    getContext,
    admitCall: (req, pricing) => gate?.admitCall(req, pricing),
    beforeCall: (pricing) => hardBudget?.beforeCall(pricing),
    onCall: (call, pricing) => {
      hardBudget?.recordCall(call, pricing);
      gate?.recordCall(call, pricing);
    },
  }).wrapProvider(model.provider);
  const ended: Record<string, unknown> = {};
  const call = (name: string, extra?: Partial<ModelRequest>): void => {
    void provider.generate(request(name, extra)).then(
      () => (ended[name] = "answered"),
      (error: unknown) => (ended[name] = error),
    );
  };
  const inSociety = (name: string, extra?: Partial<ModelRequest>): void =>
    withSocietyModelRetry(() => call(name, extra), true);
  return { ...model, gate, billed, ended, provider, call, inSociety };
}
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("a chat's budgets and its model calls", () => {
  it("lets a society's call wait while the calls in flight may use the rest, and refuses it only once the budget is spent", async () => {
    const c = chat({ tokenBudget: 3_000 });
    for (const name of ["a", "b", "c", "d"]) c.inSociety(name);
    await settled();
    // Each call holds 1,000 in and 1,024 out before one has finished: one fits, the others wait.
    expect(c.names()).toEqual(["a"]);
    c.open[0]!.answer();
    await settled();
    // 1,200 used; the next is expected to use 1,200, and a third would pass 3,000.
    expect(c.names()).toEqual(["a", "b"]);
    c.open[1]!.answer();
    await settled();
    expect(c.names()).toEqual(["a", "b", "c"]);
    expect(c.ended["d"]).toBeUndefined();
    c.open[2]!.answer();
    await settled();
    expect(c.gate!.spent().totalTokens).toBe(3 * CALL_TOKENS);
    expect(c.names()).toEqual(["a", "b", "c"]);
    expect(c.ended["d"]).toBeInstanceOf(SocietySpendBudgetError);
  });

  it("holds a call at the price of its long prompt and of the service tier it asks for, before it is sent", async () => {
    const tierKey = Symbol.for("omega.model-provider.request-service-tier");
    const prompt = (tokens: number): Partial<ModelRequest> => ({
      messages: [{ role: "user", content: "x".repeat(tokens * 4) }],
      maxOutputTokens: 1,
    });
    // OpenAI's gpt-6-luna: $0.10 per million input tokens up to 272,000 of them, $0.20 above, and twice each on priority.
    const standard = (270_000 * 0.1) / 1e6;
    for (const [tokens, tier, together] of [
      [270_000, undefined, 2],
      [274_000, undefined, 1],
      [270_000, "priority", 1],
    ] as const) {
      for (const budgets of [{ costBudgetUsd: 2.5 * standard }, { maxBudgetUsd: 2.5 * standard }]) {
        const model = manualModel("openai:gpt-6-luna");
        Object.defineProperty(model.provider, tierKey, { value: () => tier });
        const c = chat(budgets, model, "gpt-6-luna");
        for (const name of ["a", "b"]) c.inSociety(name, prompt(tokens));
        await settled();
        expect([tokens, tier, c.names().length]).toEqual([tokens, tier, together]);
      }
    }
  });
  it.each([
    ["--cost-budget-usd", { costBudgetUsd: 2.5 * CALL_USD }],
    ["--max-budget-usd", { maxBudgetUsd: 2.5 * CALL_USD }],
  ])("counts dollars the same way for %s", async (_flag, budgets) => {
    const c = chat(budgets);
    for (const name of ["a", "b", "c", "d", "e"]) c.inSociety(name);
    for (let i = 0; i < 5; i += 1) {
      await settled();
      c.open[i]?.answer();
    }
    await settled();
    const answered = Object.values(c.ended).filter((end) => end === "answered").length;
    // Two calls leave half a call's money, so a third goes; it spends the rest, and the others are refused.
    expect(answered).toBe(3);
    expect(c.ended["e"]).toBeInstanceOf(
      "maxBudgetUsd" in budgets ? ChatHardBudgetExceededError : SocietySpendBudgetError,
    );
  });

  it("never holds back the lead for a session budget, and makes the society wait for the lead's call", async () => {
    const c = chat({ tokenBudget: 3_000 });
    c.call("lead");
    c.call("side");
    c.inSociety("member");
    await settled();
    expect(c.names()).toEqual(["lead", "side"]);
    c.open[0]!.answer();
    c.open[1]!.answer();
    await settled();
    expect(c.names()).toEqual(["lead", "side", "member"]);
    c.open[2]!.answer();
    await settled();
    c.inSociety("refused");
    c.call("lead again");
    await settled();
    expect(c.ended["refused"]).toBeInstanceOf(SocietySpendBudgetError);
    expect(c.names()).toEqual(["lead", "side", "member", "lead again"]);
  });

  it("does not stop a delegated society, which the session's budgets only count", async () => {
    const c = chat({ tokenBudget: 1_000 });
    for (const name of ["a", "b"]) withSocietyModelRetry(() => c.call(name));
    await settled();
    expect(c.names()).toEqual(["a", "b"]);
    for (const call of c.open) call.answer();
    await settled();
    withSocietyModelRetry(() => c.call("after the budget"));
    // Started by a member of a society the budget stops, it stops with that society.
    withSocietyModelRetry(() => withSocietyModelRetry(() => c.call("inside a stopped one")), true);
    await settled();
    expect(c.names()).toEqual(["a", "b", "after the budget"]);
    expect(c.ended["inside a stopped one"]).toBeInstanceOf(SocietySpendBudgetError);
  });

  it("lets a member's call go before a new team's planning", async () => {
    const c = chat({ tokenBudget: 100_000 });
    const plan = (name: string) =>
      c.inSociety(name, {
        agent: { id: "society-goal-planner", name, instructions: "", model: "gpt-4o" },
      } as Partial<ModelRequest>);
    const large = { messages: [{ role: "user", content: "x".repeat(360_000) }] } as never;
    c.inSociety("running", large);
    plan("plan 1");
    c.inSociety("member", large);
    plan("plan 2");
    await settled();
    expect(c.names()).toEqual(["running", "plan 1"]);
    c.open[0]!.answer();
    await settled();
    expect(c.names()).toEqual(["running", "plan 1", "member"]);
    for (const call of [...c.open]) call.answer();
    await vi.waitFor(
      () => expect(c.names()).toEqual(["running", "plan 1", "member", "plan 2"]),
      5_000,
    );
  });

  it("gives the room of a failed, canceled or half-read call back", async () => {
    const c = chat({ tokenBudget: 2_500 });
    const stop = new AbortController();
    c.inSociety("fails");
    c.inSociety("canceled", { signal: stop.signal });
    c.inSociety("next");
    await settled();
    expect(c.names()).toEqual(["fails"]);
    c.open[0]!.fail(new Error("503"));
    await settled();
    expect(c.names()).toEqual(["fails", "canceled"]);
    stop.abort(new Error("stopped"));
    await settled();
    expect(c.names()).toEqual(["fails", "canceled", "next"]);

    const waiting = new AbortController();
    c.inSociety("leaves the queue", { signal: waiting.signal });
    await settled();
    waiting.abort(new Error("stopped"));
    await settled();
    expect(c.ended["leaves the queue"]).toEqual(new Error("stopped"));
    expect(c.names()).toEqual(["fails", "canceled", "next"]);
  });

  it("loses no room and refuses no work while money is left when most calls fail", async () => {
    let sent = 0;
    const model = manualModel();
    /** Of seven calls: one answers, one fails, one is rate limited once, one is killed and never ends, three break off. */
    model.provider.generate = async (req) => {
      sent += 1;
      const kind = Number(req.agent.name.split(" ")[1]) % 7;
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (kind === 1) throw new ModelProviderHttpError("unavailable", 400, undefined);
      if (kind === 2 && !limited.has(req.agent.name)) {
        limited.add(req.agent.name);
        throw new ModelProviderHttpError("rate limited", 429, 1);
      }
      if (kind === 3) return new Promise<ModelResponse>(() => undefined);
      return {
        content: "done",
        usage: { inputTokens: INPUT_TOKENS, outputTokens: OUTPUT_TOKENS },
      } as ModelResponse;
    };
    const limited = new Set<string>();
    model.provider.stream = async function* (req): AsyncIterable<ModelStreamEvent> {
      sent += 1;
      yield { kind: "model.stream.delta", content: req.agent.name } as unknown as ModelStreamEvent;
      throw new Error("the connection broke");
    };
    const budget = 40 * CALL_TOKENS;
    const c = chat({ tokenBudget: budget }, model);
    const retrying = createRetryingModelProvider(
      c.provider,
      withRefusedRetry({ maxRetries: 6, baseDelayMs: 1, maxDelayMs: 1 }),
    );
    const work = Array.from({ length: 140 }, (_, i) =>
      withSocietyModelRetry(async () => {
        if (i % 7 > 3) {
          for await (const _event of c.provider.stream!(request(`call ${i}`))) continue;
          return;
        }
        const kill = new AbortController();
        const killed = new Promise((_, reject) =>
          kill.signal.addEventListener("abort", () => reject(new Error("killed"))),
        );
        if (i % 7 === 3) setTimeout(() => kill.abort(new Error("killed")), 20);
        await Promise.race([
          retrying.generate(request(`call ${i}`, { signal: kill.signal })),
          killed,
        ]);
      }, true),
    );
    const outcomes = await Promise.allSettled(work);
    // A call killed while it waits was never sent: all others were, the rate-limited ones twice.
    expect(sent).toBeGreaterThanOrEqual(140);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(40);
    for (const outcome of outcomes)
      if (outcome.status === "rejected")
        expect(outcome.reason).not.toBeInstanceOf(SocietySpendBudgetError);
  });

  it("holds a streamed call until its usage is counted, or its reader leaves", async () => {
    const model = manualModel();
    const streamed: string[] = [];
    model.provider.stream = async function* (req): AsyncIterable<ModelStreamEvent> {
      streamed.push(req.agent.name);
      yield { kind: "model.stream.delta", content: "a" } as unknown as ModelStreamEvent;
      yield {
        kind: "model.stream.completed",
        response: {
          content: "a",
          usage: { inputTokens: INPUT_TOKENS, outputTokens: OUTPUT_TOKENS },
        },
      } as unknown as ModelStreamEvent;
    };
    const c = chat({ tokenBudget: 2_500 }, model);
    const read = (name: string) =>
      withSocietyModelRetry(() => c.provider.stream!(request(name))[Symbol.asyncIterator](), true);
    const first = read("first");
    await withSocietyModelRetry(() => first.next(), true);
    const second = read("second");
    const waiting = withSocietyModelRetry(() => second.next(), true);
    await settled();
    expect(streamed).toEqual(["first"]);
    await first.return!();
    await waiting;
    expect(streamed).toEqual(["first", "second"]);
    await second.next();
    // Its usage is counted with its completed event, so the next call starts before the stream is closed.
    c.inSociety("third");
    await settled();
    expect(c.names()).toEqual(["third"]);
  });

  it.each([
    ["--token-budget", { tokenBudget: CALL_TOKENS }, SocietySpendBudgetError],
    ["--cost-budget-usd", { costBudgetUsd: CALL_USD }, SocietySpendBudgetError],
    ["--max-budget-usd", { maxBudgetUsd: CALL_USD }, ChatHardBudgetExceededError],
  ])("asks again before a refused call is sent again: %s", async (_flag, budgets, refusal) => {
    const c = chat(budgets);
    const retrying = createRetryingModelProvider(
      c.provider,
      withRefusedRetry({ maxRetries: 6, baseDelayMs: 50, maxDelayMs: 50 }),
    );
    const refused = withSocietyModelRetry(() => retrying.generate(request("limited")), true).catch(
      (error: unknown) => error,
    );
    await settled();
    // While the refused call waits to be sent again, another one starts and spends the budget.
    c.open[0]!.fail(new ModelProviderHttpError("rate limited", 429, 1));
    c.inSociety("spender");
    await settled();
    c.inSociety("one more");
    for (let i = 1; i < 6; i += 1) {
      c.open[i]?.answer();
      await settled();
    }
    expect(await refused).toBeInstanceOf(refusal);
    expect(c.names().filter((name) => name === "limited")).toHaveLength(1);
  });

  it("counts a call once: when it finishes, and not again when its turn settles", async () => {
    const c = chat({ tokenBudget: 10_000 });
    c.call("lead");
    c.inSociety("member");
    await settled();
    for (const call of c.open) call.answer();
    await settled();
    expect(c.gate!.spent().totalTokens).toBe(2 * CALL_TOKENS);
    c.billed.totalTokens += CALL_TOKENS;
    expect(c.gate!.spent().totalTokens).toBe(2 * CALL_TOKENS);
    c.billed.totalTokens += CALL_TOKENS;
    expect(c.gate!.spent().totalTokens).toBe(2 * CALL_TOKENS);
    // A new session starts from nothing.
    c.billed.totalTokens = 0;
    expect(c.gate!.spent().totalTokens).toBe(0);
  });

  it("asks nothing and holds nothing without a budget", async () => {
    const c = chat({});
    expect(c.gate).toBeUndefined();
    for (let i = 0; i < 20; i += 1) c.inSociety(`call ${i}`);
    // Sent in the same step as they were asked for, as before.
    expect(c.names()).toHaveLength(20);
    await settled();
  });

  it("holds no dollars for a model without a known price, and keeps each budget's rule for it", async () => {
    const c = chat({ costBudgetUsd: 0.000_001 }, manualModel("house-model"), "house-model");
    for (const name of ["a", "b", "c"]) c.inSociety(name);
    await settled();
    expect(c.names()).toEqual(["a", "b", "c"]);
    for (const call of c.open) call.answer();
    await settled();
    expect(c.gate!.spent().totalCostUsd).toBe(0);
  });
});

describe("a society of many teams with a session budget", () => {
  const PARTS = ["geography", "history", "economy"].map(
    (name) => `write the ${name}: ${`${name} `.repeat(4_000)}`,
  );
  /** Plans three parts a team, and reports as many input tokens as it was sent: most of them in a member's brief. */
  function societyModel(delayMs = 2, failEvery = 0) {
    const calls: string[] = [];
    const provider: ModelProvider = {
      id: "openai:gpt-4o",
      supports: ["text"],
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const plan = req.agent.id === "society-goal-planner";
        const index = calls.push(plan ? "plan" : "member");
        await new Promise((resolve) =>
          setTimeout(resolve, index % 7 === 0 ? delayMs * 20 : delayMs),
        );
        if (failEvery > 0 && index % failEvery === 0) throw new Error("the model failed");
        return {
          content: plan
            ? JSON.stringify({
                mode: "society",
                rationale: "one part for each subject",
                subtasks: PARTS.map((objective, i) => ({
                  id: `part-${i + 1}`,
                  objective,
                  role: "research",
                  dependsOn: [],
                  successCriterion: "the part is written",
                })),
              })
            : `The finished text of a part, call ${index}.`,
          usage: {
            inputTokens: Math.ceil(JSON.stringify(req.messages).length / 4),
            outputTokens: 60,
          },
        } as ModelResponse;
      },
    };
    return { provider, calls };
  }

  const turn = async (
    model: ReturnType<typeof societyModel>,
    budgets: { tokenBudget?: number; costBudgetUsd?: number; maxBudgetUsd?: number },
    teams = 40,
  ) => {
    const getContext = () => ({ providerId: model.provider.id, model: "gpt-4o" });
    const hardBudget =
      budgets.maxBudgetUsd === undefined
        ? undefined
        : createChatHardBudgetController({ budgetUsd: budgets.maxBudgetUsd, getContext });
    const billed = { totalTokens: 0, totalCostUsd: 0 };
    const total = { tokens: 0, largest: 0 };
    const gate = createChatSpendGate({ ...budgets, hardBudget, billed: () => billed });
    const provider = createModelCallMeter({
      getContext,
      admitCall: (req, pricing) => gate?.admitCall(req, pricing),
      beforeCall: (pricing) => hardBudget?.beforeCall(pricing),
      onCall: (call, pricing) => {
        hardBudget?.recordCall(call, pricing);
        gate?.recordCall(call, pricing);
        const used = (call?.usage.inputTokens ?? 0) + (call?.usage.outputTokens ?? 0);
        total.tokens += used;
        total.largest = Math.max(total.largest, used);
      },
    }).wrapProvider(model.provider);
    const spend = createChatSessionSpend({
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
      getModel: () => "gpt-4o",
      ...budgets,
      billed: () => billed,
      metered: () => gate?.spent(),
    });
    const result = await runSocietyChatTurn({
      text: "Write every part.",
      provider,
      rosterSeed: false,
      parallelTeams: Array.from({ length: teams }, (_, i) => `team ${i + 1}`),
      spend: spend.society({ live: true }),
    });
    return {
      result,
      total,
      spentUsd: hardBudget?.spentUsd() ?? 0,
      members: model.calls.filter((kind) => kind === "member").length,
    };
  };

  it("ends about where the budget does, with the money spent on parts and the undone ones named", async () => {
    const model = societyModel();
    const budget = 150_000;
    const { result, total, members } = await turn(model, { tokenBudget: budget });
    expect(total.tokens).toBeGreaterThan(budget);
    // At most what the calls running at the end still cost: far less than one call for each of the 16 places.
    expect(total.tokens).toBeLessThan(budget + 2 * total.largest);
    expect(members).toBeGreaterThanOrEqual(10);
    expect(result.text).toContain("Partial result");
    expect(result.unfinished?.length).toBeGreaterThan(0);
  });

  it("stops at --max-budget-usd too, and still hands back the finished parts", async () => {
    const model = societyModel();
    const { result, members, spentUsd } = await turn(model, { maxBudgetUsd: 0.4 });
    expect(spentUsd).toBeGreaterThanOrEqual(0.4);
    expect(spentUsd).toBeLessThan(0.4 + 2 * 0.03);
    expect(members).toBeGreaterThanOrEqual(8);
    expect(result.text).toContain("finished text of a part");
  });

  it("ends with nothing held when calls are slow and fail", async () => {
    const model = societyModel(2, 5);
    const { total } = await turn(model, { tokenBudget: 150_000 });
    expect(total.tokens).toBeLessThan(150_000 + 2 * total.largest);
  });

  it("runs the same calls in the same order as before without a budget", async () => {
    const model = societyModel(1);
    const { result } = await turn(model, {}, 8);
    expect(model.calls.slice(0, 8)).toEqual(Array.from({ length: 8 }, () => "plan"));
    expect(model.calls.filter((kind) => kind === "member").length).toBeGreaterThanOrEqual(24);
    expect(result.unfinished ?? []).toEqual([]);
  });
});
