/**
 * The Future AGI gateway charges for an answer that broke off, and reports no usage for it. The chat counts such an
 * answer by estimate, and a society asks for it again only when its budget covers that.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "@omega/core";
import { withSocietyModelRetry } from "../society/society-model-retry.js";
import { createSocietyRunBudget, societyRunBudgetStopText } from "../society/run-budget.js";
import { watchSocietyModel } from "../society/run-failure.js";
import { SocietySpendBudgetError } from "../society/society-usage-ledger.js";
import { sendOnceAfterText } from "./chat-model-retry.js";
import { formatCostStatus } from "./cost-surface.js";
import { createGatewayChatProvider } from "./gateway-billed-cost.js";
import type { ModelCallRecord } from "./model-call-account.js";
import { createModelCallMeter } from "./model-call-meter.js";
import { requestLedgerFromCalls } from "./request-ledger.js";
import { createChatSpendGate } from "./spend-gate.js";

const PROMPT_TOKENS = 1_000;
const PART = "x".repeat(400);
const request = {
  agent: { id: "chat", name: "Chat", model: "m", instructions: "" },
  messages: [{ role: "user", content: "x".repeat(PROMPT_TOKENS * 4 - 40) }],
  tools: [],
  modalities: ["text"],
} as unknown as ModelRequest;

const frame = (delta: object, finish: string | null = null, more: object = {}): string =>
  `data: ${JSON.stringify({
    id: "c",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...more,
  })}\n\n`;
const usage = { prompt_tokens: 900, completion_tokens: 50, total_tokens: 950 };
const wholeAnswer = (usd: number | undefined): string[] => [
  frame({ content: "All." }),
  frame({}, "stop", { usage, ...(usd === undefined ? {} : { agentcc_metadata: { cost: usd } }) }),
  "data: [DONE]\n\n",
];
type Reply = "silent" | "silent after text" | "cut after text" | "cut after usage" | "whole";

/** The same answers in the Anthropic API, which the gateway speaks too (`OMEGA_ANTHROPIC_NATIVE`). */
const event = (type: string, more: object): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
const text = (value: string): string =>
  event("content_block_delta", { index: 0, delta: { type: "text_delta", text: value } });
const NATIVE = {
  begin: [
    event("message_start", {
      message: { id: "m", role: "assistant", content: [], usage: { input_tokens: 900 } },
    }),
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
  ],
  end: [
    event("content_block_stop", { index: 0 }),
    event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 50 } }),
    event("message_stop", {}),
  ],
};

function framesOf(reply: Reply, native: boolean, usd: number | undefined): string[] {
  const part = reply.endsWith("after text");
  if (reply === "cut after usage")
    return native
      ? [
          ...NATIVE.begin,
          text(PART),
          event("message_delta", { delta: {}, usage: { output_tokens: 500 } }),
        ]
      : [
          frame({ content: PART }),
          frame({}, null, { usage: { ...usage, completion_tokens: 500, total_tokens: 1_400 } }),
        ];
  if (native)
    return reply === "whole"
      ? [...NATIVE.begin, text("All."), ...NATIVE.end]
      : [...NATIVE.begin, ...(part ? [text(PART)] : [])];
  if (reply === "whole") return wholeAnswer(usd);
  const begin = frame({ role: "assistant", content: "" });
  return part ? [begin, frame({ content: PART })] : [begin];
}

function answer(
  reply: Reply,
  signal: AbortSignal | null | undefined,
  { native = false, usd }: { native?: boolean | undefined; usd?: number | undefined } = {},
): Response {
  const frames = framesOf(reply, native, usd);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = frames.shift();
      if (next !== undefined) return controller.enqueue(new TextEncoder().encode(next));
      if (reply === "whole") return controller.close();
      if (reply.startsWith("cut")) {
        const cause = Object.assign(new Error("socket"), { code: "UND_ERR_SOCKET" });
        return controller.error(new TypeError("terminated", { cause }));
      }
      return new Promise<void>((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason as Error)),
      );
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

afterEach(() => void vi.unstubAllEnvs());

function gateway(
  replies: readonly Reply[],
  {
    futureAgi = true,
    native = false,
    tokenBudget,
    costBudgetUsd,
    usd,
  }: {
    futureAgi?: boolean;
    native?: boolean;
    tokenBudget?: number;
    costBudgetUsd?: number;
    /** What the gateway says a whole answer cost. */
    usd?: number;
  } = {},
) {
  vi.stubEnv("OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS", "300");
  let sent = 0;
  const calls: ModelCallRecord[] = [];
  const gate = createChatSpendGate({
    tokenBudget,
    costBudgetUsd,
    billed: () => ({ totalTokens: 0, totalCostUsd: 0 }),
  });
  const env = {
    OMEGA_MODEL_BASE_URL: "https://gateway.example/v1",
    OMEGA_MODEL_API_KEY: "stand-in",
    OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS: "300",
    ...(native ? { OMEGA_ANTHROPIC_NATIVE: "1" } : {}),
  };
  const physical = createGatewayChatProvider(env, "m", {
    futureAgi,
    fetch: async (_url, init) => answer(replies[sent++] ?? "whole", init?.signal, { native, usd }),
  });
  const provider = createModelCallMeter({
    getContext: () => ({ providerId: "gateway", model: "m" }),
    admitCall: (...asked) => gate?.admitCall(...asked),
    onCall: (call, pricing) => {
      if (call !== undefined) calls.push(call);
      gate?.recordCall(call, pricing);
    },
    onLeaf: sendOnceAfterText,
  }).wrapProvider(physical);
  const read = async (signal?: AbortSignal): Promise<string> => {
    let text = "";
    for await (const event of provider.stream!({ ...request, ...(signal ? { signal } : {}) })) {
      if (event.kind === "model.stream.completed") text = String(event.response?.content);
    }
    return text;
  };
  return {
    calls,
    physical,
    read,
    spent: () => gate?.spent().totalTokens,
    spentUsd: () => gate?.spent().totalCostUsd,
    sent: () => sent,
  };
}

describe("an answer of the gateway that broke off", () => {
  it.each([
    ["silent", 0],
    ["silent after text", 100],
  ] as const)("%s: counted by estimate, then the second one as reported", async (reply, out) => {
    const chat = gateway([reply], { tokenBudget: 1_000_000 });
    expect(await chat.read()).toBe("All.");
    expect(chat.calls).toMatchObject([
      { completed: false, estimated: true, usage: { outputTokens: out } },
      { completed: true, usage: { inputTokens: 900, outputTokens: 50 } },
    ]);
    const first = chat.calls[0]!.usage.inputTokens!;
    expect(first).toBeGreaterThan(PROMPT_TOKENS * 0.9);
    expect(first).toBeLessThan(PROMPT_TOKENS * 1.1);
    expect(chat.calls[1]).not.toHaveProperty("estimated");
    expect(chat.spent()).toBe(first + out + 950);

    const requests = requestLedgerFromCalls(
      chat.calls.map((call) => ({ call, source: "lead" as const })),
    );
    const cost = { inputTokens: 0, outputTokens: 0, usd: 0, priced: false, requests };
    const shown = formatCostStatus(cost, false);
    expect(shown).toContain("last turn: 2 physical requests");
    expect(shown).toContain(`${first} tok in · ${out} out · not completed, estimated`);
    expect(shown.match(/estimated/gu)).toHaveLength(1);
  });

  it("cut after text: counted by estimate, and not asked for again", async () => {
    const chat = gateway(["cut after text"]);
    await expect(chat.read()).rejects.toThrow();
    expect(chat.sent()).toBe(1);
    expect(chat.calls).toMatchObject([{ estimated: true, usage: { outputTokens: 100 } }]);
  });

  it("stopped by the person, or from a server of your own: no estimate", async () => {
    const stop = new AbortController();
    const stopped = gateway(["silent after text"]);
    setTimeout(() => stop.abort(new Error("stopped")), 50);
    await expect(stopped.read(stop.signal)).rejects.toThrow();
    const own = gateway(["silent after text"], { futureAgi: false });
    expect(await own.read()).toBe("All.");
    for (const call of [...stopped.calls, ...own.calls])
      expect(call).not.toHaveProperty("estimated");
  });
});

describe("a society that asks again for such an answer", () => {
  const inSociety = (chat: ReturnType<typeof gateway>): Promise<string> =>
    withSocietyModelRetry(() => chat.read(), true);

  it("does so when the rest of the budget covers it", async () => {
    const chat = gateway(["silent after text"], { tokenBudget: 4_000 });
    expect(await inSociety(chat)).toBe("All.");
    expect(chat.sent()).toBe(2);
  });

  it("does not when the rest is too small, and says which budget it was", async () => {
    const chat = gateway(["silent after text"], { tokenBudget: 2_500 });
    const failed = await inSociety(chat).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(SocietySpendBudgetError);
    expect(String(failed)).toContain("session token budget");
    expect(chat.sent()).toBe(1);
    expect(chat.spent()).toBeLessThan(2_500);
  });

  it("the lead is not stopped by a budget that only warns", async () => {
    const chat = gateway(["silent after text"], { tokenBudget: 1_200 });
    expect(await chat.read()).toBe("All.");
    expect(chat.sent()).toBe(2);
  });
});

describe("the gateway's Anthropic API in a line chat", () => {
  it("asks once more after a silence, also when text had come, and counts both", async () => {
    const chat = gateway(["silent after text"], { native: true, tokenBudget: 1_000_000 });
    expect(await chat.read()).toBe("All.");
    expect(chat.sent()).toBe(2);
    expect(chat.calls).toMatchObject([
      { completed: false, estimated: true, usage: { inputTokens: 900, outputTokens: 100 } },
      { completed: true, usage: { inputTokens: 900, outputTokens: 50 } },
    ]);
  });

  it("asks once after a cut, and no third time after two silences", async () => {
    const cut = gateway(["cut after text"], { native: true });
    await expect(cut.read()).rejects.toThrow();
    expect(cut.sent()).toBe(1);
    const silent = gateway(["silent after text", "silent after text"], { native: true });
    await expect(silent.read()).rejects.toThrow();
    expect(silent.sent()).toBe(2);
  });

  it("a team does not ask again when the rest of its budget does not cover it", async () => {
    const team = gateway(["silent after text"], { native: true, tokenBudget: 2_000 });
    await expect(withSocietyModelRetry(() => team.read(), true)).rejects.toBeInstanceOf(
      SocietySpendBudgetError,
    );
    expect(team.sent()).toBe(1);
  });
});

describe("the dollars of an answer that broke off", () => {
  it("are what this provider's answers cost on average, and a team asks again only when the rest covers it", async () => {
    const replies = ["whole", "silent after text"] as const;
    const enough = gateway(replies, { costBudgetUsd: 1, usd: 0.04 });
    await enough.read();
    expect(await enough.read()).toBe("All.");
    expect(enough.spentUsd()).toBeCloseTo(0.12, 10);

    const short = gateway(replies, { costBudgetUsd: 0.1, usd: 0.04 });
    await withSocietyModelRetry(async () => {
      await short.read();
      await expect(short.read()).rejects.toBeInstanceOf(SocietySpendBudgetError);
    }, true);
    expect(short.sent()).toBe(2);
    expect(short.spentUsd()).toBeCloseTo(0.08, 10);
  });
});

describe.each([false, true])("omega society run (Anthropic API: %s)", (native) => {
  const run = async (replies: readonly Reply[], tokens: number) => {
    const { physical, sent } = gateway(replies, { native });
    const watched = watchSocietyModel(physical);
    const budget = createSocietyRunBudget({ tokens }, "m");
    let used = 0;
    let error: unknown;
    try {
      for await (const event of budget.wrap(watched.provider).stream!({
        ...request,
        maxOutputTokens: 100,
      })) {
        if (event.kind !== "model.stream.completed") continue;
        const { inputTokens = 0, outputTokens = 0 } = event.response?.usage ?? {};
        used = inputTokens + outputTokens;
      }
    } catch (caught) {
      error = caught;
    }
    const silent = watched.silentUsage();
    return { budget, error, sent, total: used + silent.inputTokens + silent.outputTokens };
  };

  it("counts the silent request against the budget and in the usage", async () => {
    const { budget, error, sent, total } = await run(["silent after text"], 2_500);
    expect(error).toBeUndefined();
    expect(sent()).toBe(2);
    expect(total).toBeGreaterThan(1_900);
    budget.charge(2_500 - total - 1);
    expect(budget.stopped()).toBeUndefined();
    budget.charge(1);
    expect(budget.stopped()).toEqual({ flag: "--token-budget", used: 2_500, limit: 2_500 });
  });

  it.each([
    [["silent after text", "silent after text"], 2],
    [["cut after text"], 1],
  ] as const)("counts each request of %j, whose answer never came", async (replies, requests) => {
    const { budget, error, sent, total } = await run(replies, 5_000);
    expect(error).toBeDefined();
    expect(sent()).toBe(requests);
    expect(total).toBeGreaterThanOrEqual(requests * 1_000);
    budget.charge(5_000 - total - 1);
    expect(budget.stopped()).toBeUndefined();
    budget.charge(1);
    expect(budget.stopped()?.used).toBe(5_000);
  });

  it("counts what the gateway reported for an answer that broke off after it", async () => {
    const { budget, error, sent, total } = await run(["cut after usage"], 1_401);
    expect(error).toBeDefined();
    expect(sent()).toBe(1);
    expect(total).toBe(1_400);
    expect(budget.stopped()).toBeUndefined();
    budget.charge(1);
    expect(budget.stopped()?.used).toBe(1_401);
  });

  it("does not ask again when the rest does not cover it, and says so", async () => {
    const { budget, error, sent, total } = await run(["silent after text"], 1_500);
    expect(sent()).toBe(1);
    const stop = {
      flag: "--token-budget",
      used: total,
      limit: 1_500,
      secondRequest: true,
    } as const;
    expect(budget.stopped()).toEqual(stop);
    expect(error).toMatchObject({ name: "SocietyRunBudgetSpentError" });
    expect(societyRunBudgetStopText(stop)).toBe(
      `stopped at the token budget: ${total} of 1500 tokens used (--token-budget); an answer went silent, and the rest does not cover asking for it again`,
    );
  });
});
