// A rate limit is mostly counted by the minute. Omega's own commands let a call wait until the minute is over, where the
// usual tries are over in a few seconds.
import { describe, expect, it } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import {
  createRetryingModelProvider,
  isModelTransportFinal,
  isModelTransportRetriesExhausted,
  type ModelRetryOptions,
} from "./model-retry.js";
import { withRefusedRetry } from "./models.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

/** What Omega's own commands put into the options: no public option has a name for it. */
const waitsFor = (totalMs: unknown): object => ({
  [Symbol.for("omega.model-retry.rate-limit-backoff")]: { totalMs },
});
const isPause = (info: object): boolean =>
  (info as Record<symbol, unknown>)[Symbol.for("omega.model-retry.rate-limit-pause")] === true;

const request = {
  agent: { id: "a", name: "A", instructions: "", model: "m" },
  messages: [],
  tools: [],
  modalities: ["text"],
} as unknown as ModelRequest;
const answer = { content: "done" } as ModelResponse;
const LIMIT =
  'Model provider m failed: 429 {"error":{"message":"Rate limit reached for requests"}}';
const limited = (retryAfterMs?: number, message = LIMIT, status = 429): Error =>
  new ModelProviderHttpError(message, status, retryAfterMs);

/** Runs calls against a clock of its own. `answers`: what the provider throws or gives at `at` ms, for its n-th request. */
function setUp(
  answers: (at: number, n: number) => Error | ModelResponse,
  options: ModelRetryOptions = {},
) {
  let clock = 0;
  const sent: number[] = [];
  const waits: number[] = [];
  const reply = (): ModelResponse => {
    sent.push(clock);
    const next = answers(clock, sent.length);
    if (next instanceof Error) throw next;
    return next;
  };
  const provider: ModelProvider = {
    id: "m",
    generate: async () => reply(),
    async *stream(): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.stream.started" } as ModelStreamEvent;
      yield { kind: "model.stream.completed", response: reply() } as ModelStreamEvent;
    },
  };
  const all = withRefusedRetry({
    ...waitsFor(90_000),
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
    ...options,
  });
  return {
    sent,
    waits,
    provider: createRetryingModelProvider(provider, all),
    inner: provider,
    options: all,
  };
}
const sum = (waits: readonly number[]): number => waits.reduce((total, ms) => total + ms, 0);
const failure = async (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );
const collect = async (stream: AsyncIterable<ModelStreamEvent>): Promise<string[]> => {
  const kinds: string[] = [];
  for await (const event of stream) kinds.push(event.kind);
  return kinds;
};

describe("a rate limit whose answer names no time to wait", () => {
  it("is waited out for longer than a minute, with waits that grow, and then ends the call", async () => {
    for (let round = 0; round < 40; round += 1) {
      const { provider, sent, waits } = setUp(() => limited());
      const error = await failure(provider.generate(request));
      expect(sum(waits)).toBeGreaterThanOrEqual(74_999);
      expect(sum(waits)).toBeLessThanOrEqual(90_001);
      expect(waits[0]).toBeLessThanOrEqual(1_000);
      expect(Math.max(...waits)).toBeLessThanOrEqual(31_000);
      // One request for each wait, and not many: a refused request can count against the limit too.
      expect(sent).toHaveLength(waits.length + 1);
      expect(sent.length).toBeLessThanOrEqual(12);
      expect(isModelTransportFinal(error) && isModelTransportRetriesExhausted(error)).toBe(true);
    }
  });

  it("gives the answer that comes when the minute is over, on both ways to call", async () => {
    const afterAMinute = (at: number) => (at >= 60_000 ? answer : limited());
    await expect(setUp(afterAMinute).provider.generate(request)).resolves.toBe(answer);
    expect((await collect(setUp(afterAMinute).provider.stream!(request))).at(-1)).toBe(
      "model.stream.completed",
    );
  });

  it("doubles the longest wait up to half a minute", async () => {
    const { provider, waits } = setUp(() => limited(), { random: () => 1 - Number.EPSILON });
    await failure(provider.generate(request));
    expect(waits.map((ms) => Math.round(ms / 1_000))).toEqual([1, 2, 4, 8, 16, 30, 29]);
  });

  it("does not bring back together, or end together, calls that were refused together", async () => {
    const calls = await Promise.all(
      // Real chance draws the waits: with 12 calls too few of them differ in one run of 37, with 40 in none of 40,000.
      Array.from({ length: 40 }, async () => {
        const { provider, sent } = setUp(() => limited());
        await failure(provider.generate(request));
        return sent;
      }),
    );
    for (const at of [4, 5, 6])
      expect(
        new Set(calls.map((sent) => Math.floor(sent[at]! / 1_000))).size,
        `try ${at + 1}`,
      ).toBeGreaterThan(3);
    expect(new Set(calls.map((sent) => Math.floor(sent.at(-1)! / 1_000))).size).toBeGreaterThan(3);
  });

  it.each([
    [
      "529",
      limited(
        undefined,
        'Model provider m failed: 529 {"type":"error","error":{"type":"overloaded_error"}}',
        529,
      ),
    ],
    [
      "503 that says overloaded",
      limited(
        undefined,
        "Model provider m failed: 503 The model is overloaded. Please try again later.",
        503,
      ),
    ],
  ])("holds for %s too", async (_name, error) => {
    const { provider, waits } = setUp(() => error, { resendGatewayErrorStatus: true });
    await failure(provider.generate(request));
    expect(sum(waits)).toBeGreaterThanOrEqual(74_999);
  });

  it("leaves the usual tries of the call to its other failures", async () => {
    const down = new ModelProviderHttpError("Model provider m failed: 503 unavailable", 503);
    const { provider, sent, waits } = setUp((_at, n) => (n <= 5 ? limited() : down), {
      jitter: "none",
    });
    await failure(provider.generate(request));
    expect(sent).toHaveLength(5 + 4);
    expect(waits.slice(5)).toEqual([500, 1_000, 2_000]);
  });
});

describe("a rate limit whose answer names the time", () => {
  it("is waited out as before, and after the usual tries only until the call has waited long enough", async () => {
    const { provider, sent, waits } = setUp(() => limited(20_000));
    await failure(provider.generate(request));
    expect(waits.every((ms) => ms >= 20_000 && ms <= 30_000)).toBe(true);
    expect(sent.length).toBeGreaterThanOrEqual(4);
    expect(sum(waits)).toBeLessThanOrEqual(90_001);
  });

  it("goes on after three short waits, where the limit came back each time", async () => {
    const now = setUp(() => limited(0));
    await failure(now.provider.generate(request));
    expect(now.waits.slice(0, 3).every((ms, n) => ms <= 500 * 2 ** n)).toBe(true);
    expect(sum(now.waits)).toBeGreaterThanOrEqual(74_999);
    await expect(
      setUp((at) => (at >= 45_000 ? answer : limited(1_000))).provider.generate(request),
    ).resolves.toBe(answer);
  });

  it("is never cut short, never above the caller's limit but for the part that spreads the calls, and not waited out above it", async () => {
    const firsts = await Promise.all(
      Array.from({ length: 40 }, async () => {
        const { provider, waits } = setUp((_at, n) => (n === 1 ? limited(60_000) : answer));
        await provider.generate(request);
        return waits[0]!;
      }),
    );
    expect(Math.min(...firsts)).toBeGreaterThanOrEqual(60_000);
    expect(Math.max(...firsts)).toBeLessThanOrEqual(75_000);
    expect(new Set(firsts.map((ms) => Math.floor(ms / 1_000))).size).toBeGreaterThan(3);
    const long = setUp(() => limited(61_000));
    await failure(long.provider.generate(request));
    expect(long.sent).toHaveLength(1);
  });
});

describe("what is not waited out", () => {
  it.each([
    ["a spent quota", 'Model provider m failed: 429 {"error":{"code":"insufficient_quota"}}', 1],
    [
      "a limit for each day",
      "Model provider m failed: 429 Rate limit exceeded: free-models-per-day",
      4,
    ],
    [
      "a limit named by its short word",
      "Model provider m failed: 429 Rate limit reached on tokens per day (TPD)",
      4,
    ],
  ])("%s", async (_name, message, requests) => {
    const { provider, sent, waits } = setUp(() => limited(undefined, message));
    await failure(provider.generate(request));
    expect(sent).toHaveLength(requests);
    expect(sum(waits)).toBeLessThanOrEqual(3_500);
  });

  it("anything without the option, with no retry at all, or where the caller leaves this one to the usual tries", async () => {
    for (const [options, requests] of [
      [{ [Symbol.for("omega.model-retry.rate-limit-backoff")]: undefined }, 4],
      [{ maxRetries: 0 }, 1],
      [waitsFor(0), 4],
      [waitsFor(() => 0), 4],
    ] as const) {
      const { provider, sent } = setUp(() => limited(), options);
      await failure(provider.generate(request));
      expect(sent).toHaveLength(requests);
    }
  });

  it("a call that was cancelled: its wait ends at once", async () => {
    const stop = new AbortController();
    const { inner } = setUp(() => limited());
    const provider = createRetryingModelProvider(
      inner,
      withRefusedRetry({
        ...waitsFor(90_000),
        onRetry: () => setTimeout(() => stop.abort(new Error("stopped")), 5),
      }),
    );
    const started = Date.now();
    await expect(provider.generate({ ...request, signal: stop.signal })).rejects.toThrow("stopped");
    expect(Date.now() - started).toBeLessThan(450);
  });

  it("a caller's own budget of waits", async () => {
    const { provider, waits } = setUp(() => limited(), { totalRetryBudgetMs: 10_000 });
    await failure(provider.generate(request));
    expect(sum(waits)).toBeLessThanOrEqual(10_000);
  });
});

it("tells the host which retry is one of these, and a wrapper around the wrapper keeps them", async () => {
  const told: (readonly [number, boolean])[] = [];
  const { inner, options, sent } = setUp((_at, n) =>
    n <= 2 ? limited() : n === 3 ? limited(5_000) : answer,
  );
  const around = createRetryingModelProvider(createRetryingModelProvider(inner, options), {
    sleep: async () => {},
    onRetry: (info) => told.push([info.attempt, isPause(info)]),
  });
  await around.generate(request);
  expect(told).toEqual([
    [1, true],
    [2, true],
    [3, false],
  ]);
  expect(sent).toHaveLength(4);
  expect(() => createRetryingModelProvider(inner, waitsFor(Number.NaN))).toThrow(/totalMs/u);
});
