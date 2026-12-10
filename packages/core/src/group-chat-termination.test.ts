import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { agent, createOmega, type OmegaApp } from "./framework.js";
import { createGroupChat, type GroupChatMessage, type GroupChatOptions } from "./group-chat.js";
import { OmegaStructuredOutputError } from "./structured-output-repair.js";
import type { ModelProvider, ModelResponse, RunOutput } from "./types.js";

// Runtime namespace lookup keeps the initial RED failures attached to named tests.
type Context = { readonly transcript: readonly GroupChatMessage[]; readonly elapsedMs: number; readonly totalTokens: number };
type Decision = { readonly stop: boolean; readonly reason: string | undefined };
type Condition = (context: Context) => Decision;
const api = core as unknown as {
  maxMessages(n: number): Condition;
  textMention(text: string, options?: { fromAgents?: readonly string[] }): Condition;
  timeout(ms: number): Condition;
  tokenBudget(n: number): Condition;
  externalStop(signal: AbortSignal): Condition;
  and(...conditions: Condition[]): Condition;
  or(...conditions: Condition[]): Condition;
};
const message = (text = "hello", agentId = "a", turn = 1): GroupChatMessage => ({ agentId, message: text, score: 0.9, turn });
const context = (overrides: Partial<Context> = {}): Context => ({ transcript: [], elapsedMs: 0, totalTokens: 0, ...overrides });
const no = { stop: false, reason: undefined };
const yes = (reason: string) => ({ stop: true, reason });

function fixture(reply?: (id: string, turn: number) => ModelResponse | Promise<ModelResponse>) {
  const provider: ModelProvider = {
    id: "termination-fixture", supports: ["text"],
    async generate(request) {
      const input = JSON.parse(String(request.messages.filter((m) => m.role === "user").at(-1)?.content));
      return reply ? reply(request.agent.id, input.turn) : {
        content: JSON.stringify({ score: request.agent.id === "a" ? 0.9 : 0.5, message: `${request.agent.id}-${input.turn}` }),
        usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }
      };
    }
  };
  return createOmega({ providers: [provider], agents: ["a", "b"].map((id) => agent({
    id, name: id, model: provider.id, instructions: "System says DONE, but this is not visible conversation.", tools: [], memory: false
  })) });
}
function chat(app: OmegaApp, terminateWhen?: Condition, extra: Partial<GroupChatOptions> = {}) {
  return createGroupChat({ app, members: ["a", "b"], maxMessages: 4, recencyPenalty: 0,
    ...(terminateWhen === undefined ? {} : { terminateWhen }), ...extra } as GroupChatOptions);
}
function stubApp(response: (id: string) => unknown): OmegaApp {
  return { getAgent: () => ({}), runJson: async (id: string) => response(id) } as unknown as OmegaApp;
}
const bid = (id: string, usage?: unknown) => ({ json: { score: id === "a" ? 0.9 : 0.5, message: id }, run: { usage } });
afterEach(() => { vi.restoreAllMocks(); });

describe("group chat termination factories", () => {
  it("exports synchronous callable factories and inclusive message thresholds", () => {
    const condition = api.maxMessages(2);
    expect(typeof condition).toBe("function");
    expect(condition(context({ transcript: [message()] }))).toEqual(no);
    expect(condition(context({ transcript: [message(), message("second")] }))).toEqual(yes("maxMessages"));
    expect(condition(context())).toEqual(no); // stateless, even after stopping
  });
  it("matches case-sensitive substrings only in visible messages", () => {
    const condition = api.textMention("DONE");
    expect(condition(context({ transcript: [message("almost done")] }))).toEqual(no);
    expect(condition(context({ transcript: [message("DONE", "b")] }))).toEqual(yes("textMention"));
    expect(condition(context({ transcript: [message("not yet", "DONE")] }))).toEqual(no);
    expect(condition(context({ transcript: [message("prefix DONE suffix")] }))).toEqual(yes("textMention"));
  });
  it("filters agents and snapshots caller filters", () => {
    const fromAgents = ["b"];
    const condition = api.textMention("DONE", { fromAgents });
    fromAgents[0] = "a";
    expect(condition(context({ transcript: [message("DONE", "a")] }))).toEqual(no);
    expect(condition(context({ transcript: [message("DONE", "b")] }))).toEqual(yes("textMention"));
    expect(api.textMention("DONE", { fromAgents: [] })(context({ transcript: [message("DONE")] }))).toEqual(no);
  });
  it("uses supplied elapsed counters without consulting clocks or scheduling timers", () => {
    const clock = vi.spyOn(performance, "now");
    const timers = vi.spyOn(globalThis, "setTimeout");
    const condition = api.timeout(10);
    expect(condition(context({ elapsedMs: 9 }))).toEqual(no);
    expect(condition(context({ elapsedMs: 10 }))).toEqual(yes("timeout"));
    expect(api.timeout(0)(context())).toEqual(yes("timeout"));
    expect(clock).not.toHaveBeenCalled();
    expect(timers).not.toHaveBeenCalled();
  });
  it("uses inclusive total token thresholds", () => {
    const condition = api.tokenBudget(10);
    expect(condition(context({ totalTokens: 9 }))).toEqual(no);
    expect(condition(context({ totalTokens: 10 }))).toEqual(yes("tokenBudget"));
  });
  it("reads native AbortSignal prototypes without listeners or retained stop state", () => {
    const controller = new AbortController();
    const listen = vi.spyOn(controller.signal, "addEventListener");
    const condition = api.externalStop(controller.signal);
    expect(condition(context())).toEqual(no);
    controller.abort();
    expect(condition(context())).toEqual(yes("externalStop"));
    expect(listen).not.toHaveBeenCalled();
  });
  it("composes left-to-right with short circuiting and deterministic reasons", () => {
    const last = vi.fn(() => yes("last"));
    const state = context({ transcript: [message("DONE")], totalTokens: 10 });
    expect(api.and(api.maxMessages(1), api.textMention("DONE"))(state)).toEqual(yes("and(maxMessages, textMention)"));
    expect(api.and(api.maxMessages(2), last)(state)).toEqual(no);
    expect(api.or(api.maxMessages(1), last)(state)).toEqual(yes("maxMessages"));
    expect(last).not.toHaveBeenCalled();
    expect(api.or(api.maxMessages(2), api.tokenBudget(11))(state)).toEqual(no);
    expect(api.or(api.maxMessages(2), api.tokenBudget(10))(state)).toEqual(yes("tokenBudget"));
  });
  it("bounds total tree nodes to 16, including composition nodes and repeated leaves", () => {
    let condition = api.maxMessages(1);
    for (let i = 1; i < 16; i++) condition = api.and(condition);
    expect(condition(context({ transcript: [message()] })).stop).toBe(true);
    expect(() => api.or(condition)).toThrow(/16/);
    const leaf = api.maxMessages(1);
    expect(api.or(...Array<Condition>(15).fill(leaf))(context()).stop).toBe(false);
    expect(() => api.and(...Array<Condition>(16).fill(leaf))).toThrow(/16/);
  });
  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid message/token limits %s", (n) => {
    expect(typeof api.maxMessages).toBe("function");
    expect(typeof api.tokenBudget).toBe("function");
    expect(() => api.maxMessages(n)).toThrow(TypeError);
    expect(() => api.tokenBudget(n)).toThrow(TypeError);
  });
  it("rejects malformed factory inputs and conditions", () => {
    for (const n of [-1, NaN, Infinity]) expect(() => api.timeout(n)).toThrow(TypeError);
    expect(() => api.textMention("")).toThrow(TypeError);
    expect(() => api.textMention(3 as unknown as string)).toThrow(TypeError);
    expect(() => api.textMention("x", { fromAgents: [""] })).toThrow(TypeError);
    expect(() => api.textMention("x", { fromAgents: "a" as unknown as string[] })).toThrow(TypeError);
    expect(() => api.externalStop({} as AbortSignal)).toThrow(TypeError);
    expect(() => api.and()).toThrow(TypeError);
    expect(() => api.or(null as unknown as Condition)).toThrow(TypeError);
    expect(() => chat(fixture(), true as unknown as Condition)).toThrow(TypeError);
  });
  it("rejects malformed contexts and evaluator results", async () => {
    expect(() => api.maxMessages(1)(context({ elapsedMs: -1 }))).toThrow(TypeError);
    expect(() => api.tokenBudget(1)(context({ totalTokens: NaN }))).toThrow(TypeError);
    expect(() => api.textMention("x")(context({ transcript: [null as unknown as GroupChatMessage] }))).toThrow(TypeError);
    for (const value of [undefined, true, { stop: "yes" }, { stop: true }, { stop: true, reason: "" }, Promise.resolve(yes("async"))]) {
      await expect(chat(fixture(), (() => value) as Condition).run("task")).rejects.toBeInstanceOf(TypeError);
    }
  });
  it("ignores Object.prototype fields but accepts caller class fields", async () => {
    const poisoned = { fromAgents: ["outside"], terminateWhen: () => yes("poison"), stop: true, reason: "poison", totalTokens: 999 };
    for (const [key, value] of Object.entries(poisoned)) Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
    try {
      expect(api.textMention("DONE")(context({ transcript: [message("DONE")] }))).toEqual(yes("textMention"));
      expect((await chat(stubApp((id) => bid(id, {}))).run("task")).stopReason).toBe("maxMessages");
      expect((await chat(stubApp((id) => bid(id, {})), api.tokenBudget(1)).run("task")).stopReason).toBe("maxMessages");
      await expect(chat(stubApp((id) => bid(id)), (() => ({})) as Condition).run("task")).rejects.toBeInstanceOf(TypeError);
      class Filter { get fromAgents() { return ["b"]; } }
      expect(api.textMention("DONE", new Filter())(context({ transcript: [message("DONE", "a")] }))).toEqual(no);
    } finally { for (const key of Object.keys(poisoned)) Reflect.deleteProperty(Object.prototype, key); }
  });
});

describe("group chat termination integration", () => {
  it("stops after the committed winner with conditionReason", async () => {
    const result = await chat(fixture(), api.maxMessages(2)).run("task");
    expect(result).toMatchObject({ stopReason: "condition", conditionReason: "maxMessages" });
    expect(result.transcript).toHaveLength(2);
    expect(result.bids).toHaveLength(2);
  });
  it("keeps absent-option results and prompts unchanged without clock or usage reads", async () => {
    const clock = vi.spyOn(performance, "now");
    const usage = vi.fn(() => { throw new Error("must not read usage"); });
    const app = stubApp((id) => Object.defineProperty(bid(id), "usage", { get: usage }));
    const result = await chat(app).run("task");
    expect(Object.keys(result)).toEqual(["transcript", "stopReason", "bids", "state"]);
    expect(result.stopReason).toBe("maxMessages");
    expect(clock).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
  });
  it("preserves a throwing selector's original error when terminateWhen is absent even if it aborts", async () => {
    const controller = new AbortController();
    const failure = new Error("selector failed");
    const instance = chat(stubApp((id) => bid(id)), undefined, {
      selectSpeaker() { controller.abort(); throw failure; }
    });
    await expect(instance.run("task", { signal: controller.signal })).rejects.toBe(failure);
  });
  it("ignores task, system, tool, raw output and losing bids for mentions", async () => {
    const app = stubApp((id) => ({
      json: { score: id === "a" ? 1 : 0.2, message: id === "b" ? "DONE" : "still working" },
      run: { content: "DONE", messages: [{ role: "system", content: "DONE" }, { role: "tool", content: "DONE" }], toolResults: [{ content: "DONE" }] }
    }));
    expect((await chat(app, api.textMention("DONE")).run("DONE")).stopReason).toBe("maxMessages");
    const result = await chat(fixture((id) => ({ content: JSON.stringify({ score: 1, message: id === "a" ? "DONE" : "not yet" }) })), api.textMention("DONE")).run("task");
    expect(result).toMatchObject({ stopReason: "condition", conditionReason: "textMention" });
    expect(result.transcript).toHaveLength(1);
  });
  it("uses per-run monotonic elapsed counters, evaluated only after winners", async () => {
    vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(104).mockReturnValueOnce(110);
    const result = await chat(stubApp((id) => bid(id)), api.timeout(10)).run("task");
    expect(result.transcript).toHaveLength(2);
    expect(result).toMatchObject({ stopReason: "condition", conditionReason: "timeout" });
  });
  it("counts reported runtime tokens from losing as well as winning bids", async () => {
    const seen: number[] = [];
    const limit = api.tokenBudget(20);
    const result = await chat(fixture(), (ctx) => { seen.push(ctx.totalTokens); return limit(ctx); }).run("task");
    expect(seen).toEqual([10, 20]);
    expect(result.transcript).toHaveLength(2);
    expect(result).toMatchObject({ stopReason: "condition", conditionReason: "tokenBudget" });
  });
  it("counts actual structured-output failure usage with no double counting", async () => {
    const app = fixture((id) => ({ content: id === "b" ? "not JSON" : '{"score":1,"message":"valid"}', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } }));
    const result = await chat(app, api.tokenBudget(10)).run("task");
    expect(result.transcript).toHaveLength(1);
    expect(result.bids[0]?.bids[1]?.status).toBe("failed");
    expect(result).toMatchObject({ stopReason: "condition", conditionReason: "tokenBudget" });
  });
  it("prefers aggregate usage, falls back to components including reasoning, ignores cache breakdown", async () => {
    const app = stubApp((id) => id === "a"
      ? { ...bid(id, { totalTokens: 1000 }), usage: { totalTokens: 7, inputTokens: 3, outputTokens: 2, reasoningTokens: 2 } }
      : bid(id, { inputTokens: 3, outputTokens: 2, reasoningTokens: 1, cacheReadInputTokens: 3, cacheWriteInputTokens: 2 }));
    const seen: number[] = [];
    const result = await chat(app, (ctx) => { seen.push(ctx.totalTokens); return api.tokenBudget(14)(ctx); }).run("task");
    expect(seen).toEqual([13, 26]);
    expect(result.transcript).toHaveLength(2);
  });
  it("counts known failure run fallback and locally invalid responses once", async () => {
    const app = stubApp((id) => {
      if (id === "b") throw new OmegaStructuredOutputError({ kind: "parse", errors: [], message: "bad", run: { usage: { reasoningTokens: 4 } } as RunOutput });
      return bid(id, { totalTokens: 6 });
    });
    expect((await chat(app, api.tokenBudget(10)).run("task")).transcript).toHaveLength(1);
    const localInvalid = stubApp((id) => ({ ...bid(id, { totalTokens: 5 }), json: { score: id === "a" ? 1 : 2, message: id } }));
    expect((await chat(localInvalid, api.tokenBudget(11)).run("task")).transcript).toHaveLength(2);
  });
  // review #2883 (P1 + P2): an output-guardrail-blocked bid's reported usage counts; classification cannot throw.
  it("counts the reported usage of an output-guardrail-blocked bid", async () => {
    const { OmegaGuardrailBlockedError } = await import("./guardrails.js");
    const app = stubApp((id) => {
      if (id === "b") throw new OmegaGuardrailBlockedError({ guardrailId: "g", stage: "output", action: "blocked", reason: "blocked" } as never, { usage: { totalTokens: 5 } } as RunOutput);
      return bid(id, { totalTokens: 5 });
    });
    const seen: number[] = [];
    const result = await chat(app, (ctx) => { seen.push(ctx.totalTokens); return api.tokenBudget(10)(ctx); }).run("task");
    expect(seen).toEqual([10]);
    expect(result.transcript).toHaveLength(1);
    expect(result).toMatchObject({ stopReason: "condition", conditionReason: "tokenBudget" });
  });
  it("records a bid that throws a hostile value as failed instead of escaping", async () => {
    const hostile = () => new Proxy({}, { getPrototypeOf() { throw new Error("private detail"); } });
    const app = stubApp((id) => { if (id === "b") throw hostile(); return bid(id, { totalTokens: 5 }); });
    const result = await chat(app, api.tokenBudget(5)).run("task");
    expect(result.bids[0]?.bids[1]?.status).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("private");
  });
  // review #2881 (P2): a rejecting async evaluator is refused AND its promise is observed (no unhandled rejection).
  it("observes a rejecting async evaluator's promise while refusing it", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const rejecting = (async () => { throw new Error("evaluator failed"); }) as unknown as Condition;
      await expect(chat(stubApp((id) => bid(id, { totalTokens: 1 })), rejecting).run("task")).rejects.toBeInstanceOf(TypeError);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", onUnhandled); }
  });
  // review #3254 (P2 x2): cross-realm and then-overridden rejected Promises are observed; a valid Proxy decision still validates.
  it.each(["cross-realm", "overridden then"] as const)("observes a %s rejected Promise from an evaluator", async (kind) => {
    const { runInNewContext } = await import("node:vm");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const make = (): unknown => {
        if (kind === "cross-realm") return runInNewContext("Promise.reject(new Error('evaluator failed'))");
        const rejected = Promise.reject(new Error("evaluator failed"));
        Object.defineProperty(rejected, "then", { value: () => { throw new Error("then refused"); } });
        return rejected;
      };
      await expect(chat(stubApp((id) => bid(id, { totalTokens: 1 })), (() => make()) as unknown as Condition).run("task")).rejects.toBeInstanceOf(TypeError);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", onUnhandled); }
  });
  it("accepts a valid decision behind a Proxy that refuses getPrototypeOf", async () => {
    const decision = new Proxy({ stop: true, reason: "proxied" }, { getPrototypeOf() { throw new Error("no prototype"); } });
    const result = await chat(stubApp((id) => bid(id, { totalTokens: 1 })), (() => decision) as unknown as Condition).run("task");
    expect(result).toMatchObject({ stopReason: "condition", conditionReason: "proxied" });
  });
  // review #2882 (P2): only an own terminateWhen activates termination; an inherited one is ignored.
  it("ignores an inherited terminateWhen option", async () => {
    const inherited = Object.create({ terminateWhen: () => ({ stop: true, reason: "inherited" }) });
    const options = Object.assign(inherited, { app: stubApp((id) => bid(id, { totalTokens: 1 })), members: ["a", "b"], maxMessages: 2, recencyPenalty: 0 });
    const result = await createGroupChat(options as GroupChatOptions).run("task");
    expect(result.stopReason).toBe("maxMessages");
    expect(result.transcript).toHaveLength(2);
  });
  it("treats unavailable, invalid and unreadable usage as zero", async () => {
    const app = stubApp((id) => bid(id, id === "a" ? { totalTokens: NaN, inputTokens: -1, outputTokens: Infinity } : undefined));
    const seen: number[] = [];
    await chat(app, (ctx) => { seen.push(ctx.totalTokens); return no; }).run("task");
    expect(seen).toEqual([0, 0, 0, 0]);
    const unreadable = stubApp((id) => Object.defineProperty(bid(id), "usage", { get() { throw new Error("no usage"); } }));
    expect((await chat(unreadable, api.tokenBudget(1)).run("task")).stopReason).toBe("maxMessages");
  });
  it("isolates callback mutation from transcript, results, prompts and sibling conditions", async () => {
    const corrupt: Condition = (ctx) => {
      (ctx.transcript[0] as { message: string }).message = "FORGED";
      (ctx as { totalTokens: number }).totalTokens = 999;
      return no;
    };
    const condition = api.or(corrupt, api.textMention("FORGED"), api.tokenBudget(999));
    const result = await chat(fixture(), condition).run("task");
    expect(result.stopReason).toBe("maxMessages");
    expect(result.transcript.map((m) => m.message)).toEqual(["a-1", "a-2", "a-3", "a-4"]);
    const direct = await chat(fixture(), corrupt).run("task");
    expect(direct.transcript[0]?.message).toBe("a-1");
  });
  it("externalStop stops cooperatively after a winner, not by cancelling bids", async () => {
    const signal = AbortSignal.abort();
    const result = await chat(fixture(), api.externalStop(signal)).run("task");
    expect(result).toMatchObject({ stopReason: "condition", conditionReason: "externalStop" });
    expect(result.transcript).toHaveLength(1);
  });
  it.each([false, true])("run abort wins when evaluator aborts (throws: %s)", async (throws) => {
    const controller = new AbortController();
    const result = await chat(fixture(), () => { controller.abort(); if (throws) throw new Error("cancel"); return yes("custom"); }).run("task", { signal: controller.signal });
    expect(result.stopReason).toBe("aborted");
    expect(result).not.toHaveProperty("conditionReason");
    expect(result.transcript).toHaveLength(1);
  });
  it.each([false, true])("run abort wins when selector aborts (throws: %s)", async (throws) => {
    const controller = new AbortController();
    const evaluate = vi.fn(() => yes("custom"));
    const result = await chat(fixture(), evaluate, { selectSpeaker() { controller.abort(); if (throws) throw new Error("cancel"); return "a"; } }).run("task", { signal: controller.signal });
    expect(result.stopReason).toBe("aborted");
    expect(result.transcript).toHaveLength(0);
    expect(evaluate).not.toHaveBeenCalled();
  });
  it("retains maxMessages and lull safeguards and propagates non-abort evaluator errors", async () => {
    expect((await chat(fixture(), api.maxMessages(99)).run("task")).stopReason).toBe("maxMessages");
    const condition = vi.fn(() => yes("custom"));
    const low = fixture(() => ({ content: '{"score":0,"message":"DONE"}' }));
    expect((await chat(low, condition).run("task")).stopReason).toBe("lull");
    expect(condition).not.toHaveBeenCalled();
    await expect(chat(fixture(), () => { throw new Error("custom failed"); }).run("task")).rejects.toThrow("custom failed");
  });
  it("resets elapsed counters for reused and concurrent runs", async () => {
    const clock = vi.spyOn(performance, "now");
    const instance = chat(stubApp((id) => bid(id)), api.timeout(10));
    clock.mockReturnValueOnce(100).mockReturnValueOnce(105).mockReturnValueOnce(110);
    expect((await instance.run("first")).transcript).toHaveLength(2);
    clock.mockReturnValueOnce(1000).mockReturnValueOnce(1005).mockReturnValueOnce(1010);
    expect((await instance.run("second")).transcript).toHaveLength(2);
    // Both invocations start before either turn completes. The second run starts later.
    clock.mockReturnValueOnce(2000).mockReturnValueOnce(2005)
      .mockReturnValueOnce(2009).mockReturnValueOnce(2009)
      .mockReturnValueOnce(2010).mockReturnValueOnce(2010).mockReturnValueOnce(2015);
    const [third, fourth] = await Promise.all([instance.run("third"), instance.run("fourth")]);
    expect(third.transcript).toHaveLength(2);
    expect(fourth.transcript).toHaveLength(3);
  });
  it("resets transcript and token counters for reused and concurrent runs", async () => {
    const condition = api.and(api.maxMessages(2), api.tokenBudget(20));
    const instance = chat(fixture(), condition);
    const first = await instance.run("first");
    const [second, third] = await Promise.all([instance.run("second"), instance.run("third")]);
    for (const result of [first, second, third]) {
      expect(result.transcript).toHaveLength(2);
      expect(result).toMatchObject({ stopReason: "condition", conditionReason: "and(maxMessages, tokenBudget)" });
    }
    expect(second.transcript).not.toBe(third.transcript);
  });
});
