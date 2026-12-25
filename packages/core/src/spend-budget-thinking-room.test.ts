// How much output a hard spend budget leaves a Claude model that thinks. Its thinking counts toward the limit,
// and at the flat 1,024 it could use all of it and answer nothing.
import { describe, expect, it, vi } from "vitest";
import {
  agent,
  createOmega,
  InMemoryModelResponseCache,
  InMemorySemanticResponseCache,
  OmegaRuntime,
  ProviderRegistry,
  withModelResponseCache,
  withSemanticResponseCache,
} from "./index.js";
import { AnthropicMessagesProvider } from "./models.js";
import { withTextToolCalling } from "./react-text-tools.js";
import {
  createRunCappedModelProvider,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  generateModelWithFailureProvenance,
  type OmegaSpendBudgetPolicy,
} from "./spend-budget.js";
import type { JsonObject, ModelProvider, ModelRequest } from "./types.js";

const THINKS = "claude-opus-5-6";
const PLAIN = "claude-opus-4-8";
const price = { inputPerMillionUsd: 4, outputPerMillionUsd: 20 }; // 1,000 output tokens cost $0.02
const usd = (
  maxRunUsd: number,
  more: Partial<OmegaSpendBudgetPolicy> = {},
): OmegaSpendBudgetPolicy => ({
  mode: "block",
  maxRunUsd,
  priceTable: { [`c:${THINKS}`]: price, [`c:${PLAIN}`]: price },
  ...more,
});
const request = {
  agent: { name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: "go" }],
  tools: [],
  modalities: ["text"],
} as unknown as ModelRequest;

const TEXT: JsonObject = { type: "text", text: "ok" };
const CALL: JsonObject = { type: "tool_use", id: "t1", name: "look", input: {} };

function sse(block: JsonObject, stop: string, output: number): Response {
  const delta: JsonObject =
    block.type === "text"
      ? { type: "text_delta", text: block.text! }
      : block.type === "tool_use"
        ? { type: "input_json_delta", partial_json: "{}" }
        : { type: "signature_delta", signature: "c2ln" };
  const events: JsonObject[] = [
    {
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: block.type === "text" ? { type: "text", text: "" } : block,
    },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: output } },
    { type: "message_stop" },
  ];
  return new Response(
    events
      .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

interface Stub {
  readonly maxTokens?: number;
  readonly thinkingEffort?: string;
  readonly thinkingBudget?: number;
  readonly starvedAt?: number;
  readonly reply?: JsonObject;
  readonly emptyFirst?: boolean;
  readonly output?: number;
}
/** A provider whose replies hold only thinking when the limit is at most `starvedAt`, and the `max_tokens` it sent. */
function claude(model: string, options: Stub = {}) {
  const sent: number[] = [];
  const fetch = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { max_tokens: number; stream?: boolean };
    sent.push(body.max_tokens);
    const starved = body.max_tokens <= (options.starvedAt ?? 0);
    const block = starved
      ? { type: "thinking", thinking: "", signature: "c2ln" }
      : options.emptyFirst === true && sent.length === 1
        ? { type: "text", text: "" }
        : (options.reply ?? TEXT);
    const stop = starved ? "max_tokens" : block.type === "tool_use" ? "tool_use" : "end_turn";
    const output = starved ? body.max_tokens : Math.min(options.output ?? 20, body.max_tokens);
    return body.stream === true
      ? sse(block, stop, output)
      : Response.json({
          id: "m",
          type: "message",
          role: "assistant",
          content: [block],
          stop_reason: stop,
          usage: { input_tokens: 10, output_tokens: output },
        });
  }) as typeof globalThis.fetch;
  const provider = new AnthropicMessagesProvider({
    id: `c:${model}`,
    model,
    token: async () => "k",
    authMode: "api-key",
    fetch,
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.thinkingEffort !== undefined ? { thinkingEffort: options.thinkingEffort } : {}),
    ...(options.thinkingBudget !== undefined ? { thinkingBudget: options.thinkingBudget } : {}),
  });
  return { provider, sent };
}

async function call(provider: ModelProvider, streamed: boolean): Promise<void> {
  if (streamed) for await (const _event of provider.stream!(request));
  else await provider.generate(request);
}

async function limitSent(
  model: string,
  policy: OmegaSpendBudgetPolicy,
  options: Stub & {
    readonly ask?: Partial<ModelRequest>;
    readonly wrap?: (provider: ModelProvider) => ModelProvider;
  } = {},
): Promise<number> {
  const { provider, sent } = claude(model, options);
  await createSpendBudgetedModelProvider(
    options.wrap?.(provider) ?? provider,
    createSpendBudgetLedger({ policy }),
  ).generate({ ...request, ...options.ask });
  expect(sent).toHaveLength(1);
  return sent[0]!;
}
const between = (value: number, low: number, high: number): void => {
  expect(value).toBeGreaterThan(low);
  expect(value).toBeLessThanOrEqual(high);
};

describe("the output a spend budget leaves a model that thinks", () => {
  it("is what the provider sends without a budget, when the budget pays for it", async () => {
    expect(await limitSent(THINKS, usd(20))).toBe(32_000);
    expect(
      await limitSent(THINKS, usd(20), { wrap: (provider) => withTextToolCalling(provider) }),
    ).toBe(32_000);
  });

  it("is a quarter of what is left when that is less, and near the end all but a next small call", async () => {
    between(await limitSent(THINKS, usd(1)), 12_000, 12_500); // $1 pays for 50,000 tokens
    between(await limitSent(THINKS, usd(0.1)), 3_500, 3_976); // 5,000, less 1,024 for the next call
    between(await limitSent(THINKS, { mode: "block", maxRunTokens: 6_000 }), 3_500, 4_976);
  });

  it.each([
    [
      "USD",
      usd(0.05),
      "What is left of the USD budget $0.050000 was too little for c:claude-opus-5-6 to think and answer: its last call gave no answer. Raise the budget to go on.",
    ],
    [
      "token",
      { mode: "block", maxRunTokens: 2_000 } as OmegaSpendBudgetPolicy,
      "What is left of the token budget 2000 was too little",
    ],
  ] as const)(
    "a %s budget with too little left makes the call it always made, and ends the run only without an answer",
    async (_name, policy, words) => {
      for (const streamed of [false, true]) {
        for (const reply of [TEXT, CALL]) {
          const { provider, sent } = claude(THINKS, { reply });
          await call(
            createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy })),
            streamed,
          );
          expect(sent).toEqual([1_024]);
        }
        const { provider, sent } = claude(THINKS, { starvedAt: 1_024 });
        const ledger = createSpendBudgetLedger({ policy });
        await expect(
          call(createSpendBudgetedModelProvider(provider, ledger), streamed),
        ).rejects.toThrow(words);
        expect(sent).toEqual([1_024]);
        expect(ledger.reservedSnapshot().totalTokens).toBe(0);
        expect(ledger.snapshot().outputTokens).toBe(1_024); // paid for, so counted
      }
    },
  );

  it("still refuses a call that not one output token fits", async () => {
    const { provider, sent } = claude(THINKS);
    await expect(
      call(
        createSpendBudgetedModelProvider(
          provider,
          createSpendBudgetLedger({ policy: usd(0.0001) }),
        ),
        false,
      ),
    ).rejects.toThrow(
      "Cost limit too low ($0.0001). The next call to c:claude-opus-5-6 could cost more than that. Raise the budget (maxRunUsd) to go on.",
    );
    expect(sent).toEqual([]);
  });

  it("leaves a limit that somebody set as it is", async () => {
    expect(await limitSent(THINKS, usd(20), { maxTokens: 6_000 })).toBe(6_000);
    expect(await limitSent(THINKS, usd(20), { maxTokens: 500 })).toBe(500);
    expect(await limitSent(PLAIN, usd(20), { maxTokens: 6_000, thinkingEffort: "high" })).toBe(
      6_000,
    );
    expect(await limitSent(THINKS, usd(20, { reserveOutputTokens: 1_500 }))).toBe(1_500);
    expect(await limitSent(THINKS, usd(20), { ask: { maxOutputTokens: 300 } })).toBe(300);
    between(await limitSent(THINKS, usd(0.03), { ask: { maxOutputTokens: 5_000 } }), 1_000, 1_500); // cut to what is left, as before
  });

  it("goes by whether the request thinks: with an effort, set on the provider or the request, and not without one", async () => {
    expect(await limitSent(PLAIN, usd(20))).toBe(1_024);
    between(await limitSent(PLAIN, usd(0.01)), 100, 500);
    expect(await limitSent(PLAIN, usd(20), { thinkingEffort: "high" })).toBe(32_000);
    expect(await limitSent(PLAIN, usd(20), { ask: { reasoningEffort: "high" } })).toBe(32_000);
    expect(
      await limitSent(PLAIN, usd(20), { thinkingEffort: "high", ask: { reasoningEffort: "" } }),
    ).toBe(1_024);
    expect(await limitSent(THINKS, usd(20), { thinkingBudget: 2_000 })).toBe(32_000); // the model takes no budget and thinks anyway
  });

  it("a run cap around a shared budget keeps the share of both", async () => {
    const { provider, sent } = claude(THINKS);
    const capped = () =>
      createRunCappedModelProvider(
        createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: usd(1) })),
        createSpendBudgetLedger({ policy: usd(20) }),
      );
    await capped().generate(request);
    await call(capped(), true);
    await generateModelWithFailureProvenance(capped(), request);
    expect(sent).toHaveLength(3);
    for (const limit of sent) between(limit, 12_000, 12_500); // a quarter of the 50,000 that $1 pays for, not all of them
    const limited = createSpendBudgetedModelProvider(
      provider,
      createSpendBudgetLedger({ policy: usd(0.5, { reserveOutputTokens: 700 }) }),
    );
    await createRunCappedModelProvider(
      limited,
      createSpendBudgetLedger({ policy: usd(20) }),
    ).generate(request);
    expect(sent[3]).toBe(700);
  });

  /** `count` calls started together under $0.12; each is answered once all that can start have started. */
  const together = async (model: string, count: number, policy = usd(0.12)) => {
    const { provider } = claude(model);
    const sent: number[] = [];
    const slow: ModelProvider = Object.assign(Object.create(provider) as ModelProvider, {
      generate: async (given: ModelRequest) => {
        sent.push(given.maxOutputTokens!);
        await new Promise((resolve) => {
          setTimeout(resolve, 30);
        });
        return provider.generate(given);
      },
    });
    const ledger = createSpendBudgetLedger({ policy });
    let most = 0;
    ledger.subscribe(() => {
      most = Math.max(most, ledger.snapshot().usd + ledger.reservedSnapshot().usd);
    });
    const budgeted = createSpendBudgetedModelProvider(slow, ledger);
    const results = await Promise.allSettled(
      Array.from({ length: count }, () => budgeted.generate(request)),
    );
    return {
      sent,
      most,
      answered: results.filter((result) => result.status === "fulfilled").length,
    };
  };

  it("calls that start together under a small budget are all answered, as many as with the flat allowance", async () => {
    const flat = await together(PLAIN, 5);
    expect(flat).toMatchObject({ answered: 5, sent: [1_024, 1_024, 1_024, 1_024, 1_024] });
    const thinks = await together(THINKS, 5);
    expect(thinks.answered).toBe(5);
    between(thinks.sent[0]!, 4_000, 4_976);
    expect(thinks.sent[1]).toBeGreaterThanOrEqual(1_000); // starts beside the first; the others wait for it
    for (const limit of thinks.sent) expect(limit).toBeGreaterThanOrEqual(1_000);
    expect(flat.most).toBeLessThanOrEqual(0.12);
    expect(thinks.most).toBeLessThanOrEqual(0.12);
    expect((await together(THINKS, 5, usd(1))).sent.slice(0, 3)).toEqual([
      expect.any(Number),
      expect.any(Number),
      8_192,
    ]); // no wait at $1
  });

  it("a call that waits for room ends when it is cancelled, and gets what is left when nothing ends in two minutes", async () => {
    const { provider } = claude(THINKS);
    const ledger = createSpendBudgetLedger({ policy: usd(0.12) });
    await ledger.reserve(provider, request);
    await ledger.reserve(provider, request);
    const stop = new AbortController();
    const cancelled = ledger.reserve(provider, { ...request, signal: stop.signal });
    stop.abort(new Error("cancelled by the user"));
    await expect(cancelled).rejects.toThrow("cancelled by the user");
    vi.useFakeTimers();
    try {
      const waiting = ledger.reserve(provider, request).then(
        (held) => held.maxOutputTokens,
        () => 0,
      );
      await vi.advanceTimersByTimeAsync(119_000);
      expect(ledger.reservedSnapshot().usd).toBeLessThanOrEqual(0.12);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await waiting).toBeLessThan(1_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("calls whose wait ends by time never hold more than the budget together", async () => {
    vi.useFakeTimers();
    try {
      for (const smallCall of [false, true]) {
        const { provider } = claude(THINKS);
        const ledger = createSpendBudgetLedger({ policy: usd(0.12) });
        await ledger.reserve(provider, request);
        await ledger.reserve(provider, { ...request, maxOutputTokens: 500 }); // leaves too little for a call of 1,024
        const waiting = [1, 2, 3].map(() =>
          ledger.reserve(provider, request).then(
            (held) => held.maxOutputTokens,
            () => 0,
          ),
        );
        await vi.advanceTimersByTimeAsync(60_000);
        if (smallCall) await ledger.reserve(provider, { ...request, maxOutputTokens: 20 });
        await vi.advanceTimersByTimeAsync(61_000);
        expect((await Promise.all(waiting))[0]).toBeGreaterThan(0);
        expect(ledger.reservedSnapshot().usd).toBeLessThanOrEqual(0.12);
      }
      // The same for a budget in tokens.
      const { provider } = claude(THINKS);
      const ledger = createSpendBudgetLedger({ policy: { mode: "block", maxRunTokens: 6_600 } });
      await ledger.reserve(provider, request);
      await ledger.reserve(provider, { ...request, maxOutputTokens: 500 });
      const left = 6_600 - ledger.reservedSnapshot().totalTokens;
      const waiting = [1, 2].map(() =>
        ledger.reserve(provider, request).then(
          (held) => held.maxOutputTokens,
          () => 0,
        ),
      );
      await vi.advanceTimersByTimeAsync(121_000);
      const got = await Promise.all(waiting);
      expect(ledger.reservedSnapshot().totalTokens).toBeLessThanOrEqual(6_600);
      expect(got[0]! + got[1]!).toBeLessThanOrEqual(left);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a call that waits goes on when the call before it could not be recorded", async () => {
    const { provider } = claude(THINKS);
    let records = 0;
    const ledger = createSpendBudgetLedger({
      policy: usd(0.12),
      onReserve: async () => {
        records += 1;
        if (records === 1) {
          await new Promise((resolve) => {
            setTimeout(resolve, 50);
          });
          throw new Error("disk full");
        }
      },
    });
    const lost = expect(ledger.reserve(provider, request)).rejects.toThrow("disk full");
    await ledger.reserve(provider, request);
    const start = Date.now();
    const waited = await ledger.reserve(provider, request); // fits only without the first
    await lost;
    expect(waited.maxOutputTokens).toBeGreaterThanOrEqual(1_000);
    between(Date.now() - start, 20, 5_000);
  }, 20_000);

  it("a run that waits for room ends at once when it is stopped, and does not wait past its deadline", async () => {
    const { provider, sent } = claude(THINKS);
    const ledger = createSpendBudgetLedger({ policy: usd(0.12) });
    await ledger.reserve(provider, request);
    await ledger.reserve(provider, request); // two calls that never end
    const budgeted = createSpendBudgetedModelProvider(provider, ledger);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(budgeted),
      streaming: "off",
    });
    const took = async (
      options: object,
    ): Promise<{ readonly ms: number; readonly error: string }> => {
      const start = Date.now();
      const error = await runtime
        .run(
          { id: "a", name: "A", instructions: "Answer.", model: budgeted.id },
          { input: "go" },
          options as never,
        )
        .then(
          () => "",
          (caught: unknown) => String(caught),
        );
      return { ms: Date.now() - start, error };
    };
    const stop = new AbortController();
    setTimeout(() => {
      stop.abort(new Error("stopped by the user"));
    }, 300);
    const stopped = await took({ signal: stop.signal });
    expect(stopped.error).not.toBe("");
    between(stopped.ms, 250, 2_000);
    const limited = await took({ deadline: { inMs: 700 } });
    expect(limited.error).toContain("budget");
    between(limited.ms, 600, 3_000);
    expect(sent).toEqual([]);
  }, 20_000);

  it("never holds what the next small call needs, also when the input costs more than the answer", async () => {
    const { provider } = claude(THINKS);
    const long: ModelRequest = {
      ...request,
      messages: [{ role: "user", content: "x".repeat(150_000) }],
    };
    const probe = await createSpendBudgetLedger({ policy: usd(20) }).reserve(provider, long);
    const inputUsd = probe.reservedSpend.usd - probe.maxOutputTokens * 0.00002;
    const next = 1_024 + inputUsd / 0.00002;
    const affordable = Math.floor(next * 1.3); // what is free is more than 2,048 and less than a quarter
    between(affordable - next, 2_048, affordable / 4);
    const ledger = createSpendBudgetLedger({ policy: usd(inputUsd + (affordable + 1) * 0.00002) });
    expect((await ledger.reserve(provider, long)).maxOutputTokens).toBeLessThanOrEqual(
      affordable + 1 - next,
    );
    expect((await ledger.reserve(provider, long)).maxOutputTokens).toBeGreaterThanOrEqual(1_000);
  });

  it("a cached reply whose reasoning is reported apart is used only when both fit", async () => {
    const { provider } = claude(THINKS);
    let calls = 0;
    const apart = {
      id: provider.id,
      supports: provider.supports,
      honorsMaxOutputTokens: true,
      hardBudget: provider.hardBudget,
      generate: async (given: ModelRequest) => {
        calls += 1;
        const reasoningTokens = Math.min(400, given.maxOutputTokens! - 50);
        return {
          content: `ok ${calls}`,
          usage: {
            inputTokens: 10,
            outputTokens: 50,
            reasoningTokens,
            totalTokens: 60 + reasoningTokens,
          },
        };
      },
    } as unknown as ModelProvider;
    const wrapped = withModelResponseCache(apart, new InMemoryModelResponseCache());
    const ask = async (budget: number) =>
      (
        await createSpendBudgetedModelProvider(
          wrapped,
          createSpendBudgetLedger({ policy: usd(budget) }),
        ).generate(request)
      ).content;
    expect(await ask(1)).toBe("ok 1");
    expect(await ask(1)).toBe("ok 1");
    expect(await ask(0.008)).toBe("ok 2"); // fewer than 450 tokens are left: asked again, not refused
  });

  it("a call that breaks off leaves the next one its room", async () => {
    const { provider, sent } = claude(THINKS);
    let calls = 0;
    const flaky: ModelProvider = Object.assign(Object.create(provider) as ModelProvider, {
      generate: async (given: ModelRequest) => {
        calls += 1;
        if (calls === 1) throw new Error("socket closed");
        return provider.generate(given);
      },
    });
    const budgeted = createSpendBudgetedModelProvider(
      flaky,
      createSpendBudgetLedger({ policy: usd(0.12) }),
    );
    await expect(budgeted.generate(request)).rejects.toThrow("socket closed");
    expect((await budgeted.generate(request)).content).toBe("ok");
    between(sent[0]!, 900, 1_024);
  });

  it("does not end the run of a model that thinks only when asked: it is asked again as ever", async () => {
    const { provider, sent } = claude(PLAIN, { thinkingEffort: "high", starvedAt: 1_024 });
    const omega = createOmega({
      streaming: "off",
      providers: [provider],
      agents: [agent({ id: "a", name: "A", instructions: "Answer.", model: `c:${PLAIN}` })],
      spendBudget: usd(0.05),
    } as never);
    await expect(omega.run("a", "go")).rejects.toThrow(/^Cost limit reached \(\$0\.0\d+ of \$0\.05 used\)/); // all the money, but not after one call
    expect(sent.slice(0, 2)).toEqual([1_024, 1_024]);
  });

  it("a server that never reports usage: only the first call costs more than 4,096 tokens", async () => {
    const answered = async (model: string) => {
      const { provider, sent } = claude(model);
      const silent: ModelProvider = Object.assign(Object.create(provider) as ModelProvider, {
        generate: async (given: ModelRequest) => {
          const { usage: _usage, ...rest } = await provider.generate(given);
          return rest;
        },
      });
      const ledger = createSpendBudgetLedger({ policy: usd(1) });
      const budgeted = createSpendBudgetedModelProvider(silent, ledger);
      let count = 0;
      for (let time = 0; time < 10; time += 1)
        count += await budgeted.generate(request).then(
          () => 1,
          () => 0,
        );
      expect(ledger.snapshot().usd).toBeLessThanOrEqual(1);
      return { count, sent };
    };
    expect((await answered(PLAIN)).count).toBe(10);
    const thinks = await answered(THINKS);
    between(thinks.sent[0]!, 12_000, 12_500);
    expect(thinks.sent[1]).toBe(4_096);
    expect(thinks.count).toBe(10);
  });

  it("a call that broke off lowers the limit of later calls, also of one that already waits", async () => {
    const { provider } = claude(THINKS, { output: 500 });
    const ledger = createSpendBudgetLedger({ policy: usd(1) });
    const broken = await ledger.reserve(provider, request);
    between(broken.maxOutputTokens, 12_000, 12_500);
    await ledger.settle(broken, "failed");
    expect((await ledger.reserve(provider, request)).maxOutputTokens).toBe(4_096);

    const small = createSpendBudgetLedger({ policy: usd(0.3) });
    const first = await small.reserve(provider, request);
    const second = await small.reserve(provider, request);
    await small.reserve(provider, { ...request, maxOutputTokens: 500 });
    const waits = small.reserve(provider, request);
    await small.settle(first, "outcome_unknown");
    await small.settle(second, "completed", { inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    expect((await waits).maxOutputTokens).toBe(4_096);

    const refused = createSpendBudgetLedger({ policy: usd(1) });
    await refused.settle(await refused.reserve(provider, request), "not_dispatched"); // cost nothing
    between((await refused.reserve(provider, request)).maxOutputTokens, 12_000, 12_500);
  });

  it("after broken calls a budget still answers more than half as often as with the flat allowance", async () => {
    const answered = async (model: string, breaks: number): Promise<number> => {
      const { provider } = claude(model, { output: 500 });
      const ledger = createSpendBudgetLedger({ policy: usd(1) });
      let calls = 0;
      const flaky: ModelProvider = Object.assign(Object.create(provider) as ModelProvider, {
        generate: async (given: ModelRequest) => {
          calls += 1;
          if (calls % 3 === 0 && calls <= breaks * 3) throw new Error("socket closed");
          return provider.generate(given);
        },
      });
      const budgeted = createSpendBudgetedModelProvider(flaky, ledger);
      let count = 0;
      for (;;) {
        const ended = await budgeted.generate(request).then(
          () => {
            count += 1;
            return false;
          },
          (error: unknown) => !String(error).includes("socket closed"),
        );
        if (ended) break;
      }
      expect(ledger.snapshot().usd).toBeLessThanOrEqual(1);
      return count;
    };
    for (const breaks of [0, 1, 3]) {
      const flat = await answered(PLAIN, breaks);
      expect(await answered(THINKS, breaks)).toBeGreaterThan(flat * (breaks === 0 ? 0.95 : 0.55));
    }
  });

  it.each(["off", "auto"] as const)(
    "a run whose 4,096 tokens after a broken call go into thinking says so (streaming %s)",
    async (streaming) => {
      const { provider, sent } = claude(THINKS, { starvedAt: 4_096 });
      const ledger = createSpendBudgetLedger({ policy: usd(1) });
      await ledger.settle(await ledger.reserve(provider, request), "failed");
      const omega = createOmega({
        streaming,
        providers: [createSpendBudgetedModelProvider(provider, ledger)],
        agents: [agent({ id: "a", name: "A", instructions: "Answer.", model: `c:${THINKS}` })],
      } as never);
      const outcome = await omega.run("a", "go").then(
        (result) => `answer: ${String(result.content)}`,
        (error: unknown) => String(error),
      );
      expect(sent[0]).toBe(4_096);
      expect(outcome).toMatch(/output|token|limit|budget/i);
    },
  );

  it("a response cache inside a budget answers the same question again, but not with a reply that is too long or was cut", async () => {
    const wraps = [
      (provider: ModelProvider) =>
        withModelResponseCache(provider, new InMemoryModelResponseCache()),
      (provider: ModelProvider) =>
        withSemanticResponseCache(provider, new InMemorySemanticResponseCache(), {
          embedder: { embed: async () => [1, 0] },
          namespace: "n",
          scope: "shared",
        } as never),
    ];
    for (const wrap of wraps) {
      const twice = claude(THINKS, { output: 600 });
      const wrapped = wrap(twice.provider);
      const large = createSpendBudgetedModelProvider(
        wrapped,
        createSpendBudgetLedger({ policy: usd(1) }),
      );
      for (let time = 0; time < 3; time += 1)
        expect((await large.generate(request)).content).toBe("ok");
      expect(twice.sent).toHaveLength(1);
      // 600 tokens do not fit what $0.01 pays for: asked again, not refused.
      const little = createSpendBudgetedModelProvider(
        wrapped,
        createSpendBudgetLedger({ policy: usd(0.01) }),
      );
      await little.generate(request).catch(() => undefined);
      expect(twice.sent).toHaveLength(2);
      expect(twice.sent[1]).toBeLessThan(600);
      const cut = claude(THINKS, { starvedAt: 4_096 });
      const cutWrapped = wrap(cut.provider);
      const ledger = createSpendBudgetLedger({ policy: usd(1) });
      await ledger.settle(await ledger.reserve(cutWrapped, request), "failed");
      await createSpendBudgetedModelProvider(cutWrapped, ledger).generate(request);
      expect(
        (
          await createSpendBudgetedModelProvider(
            cutWrapped,
            createSpendBudgetLedger({ policy: usd(1) }),
          ).generate(request)
        ).content,
      ).toBe("ok");
      expect(cut.sent[0]).toBe(4_096);
      expect(cut.sent).toHaveLength(2);
    }
  });

  it("a run under maxRunUsd answers, and stops after one empty call with the budget's own words when too little is left", async () => {
    const run = async (
      maxRunUsd: number,
      starvedAt: number,
      streaming: "off" | "auto" = "off",
      emptyFirst = false,
    ) => {
      const { provider, sent } = claude(THINKS, { starvedAt, emptyFirst });
      const omega = createOmega({
        streaming,
        providers: [provider],
        agents: [agent({ id: "a", name: "A", instructions: "Answer.", model: `c:${THINKS}` })],
        spendBudget: usd(maxRunUsd),
      } as never);
      const outcome = await omega.run("go").then(
        (result) => result.content,
        (error: unknown) => String(error),
      );
      return { outcome, sent };
    };
    const paid = await run(1, 1_024);
    expect(paid.outcome).toBe("ok");
    expect(paid.sent).toHaveLength(1);
    const short = await run(0.03, 1_024);
    expect(short.outcome).toContain("What is left of the USD budget $0.030000 was too little");
    expect(short.sent).toEqual([1_024]);
    expect((await run(0.03, 1_024, "auto")).sent).toEqual([1_024]);
    // A model that stopped by itself without a word is asked again, as ever.
    for (const streaming of ["off", "auto"] as const)
      expect(await run(0.03, 0, streaming, true)).toEqual({
        outcome: "ok",
        sent: [1_024, expect.any(Number)],
      });
    expect(await run(0.03, 0)).toEqual({ outcome: "ok", sent: [1_024] }); // the same budget, and a model that thinks little
  });
});
