/** `retrySocietyCalls`: a provider that already sends a refused call again keeps its rule, and a society gets its own count. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRetryingModelProvider,
  ModelProviderHttpError,
  withRefusedRetry,
  type ModelProvider,
  type ModelRequest,
  type ModelRetryOptions,
} from "@omega/core";
import { chatModelRetryOptions } from "../chat/chat-model-retry.js";
import {
  retrySocietyCalls,
  societyCallProvider,
  SOCIETY_MODEL_RETRIES,
  withSocietyModelRetry,
} from "./society-model-retry.js";

const request = { agent: { id: "a", name: "a" }, messages: [] } as unknown as ModelRequest;
const quick: ModelRetryOptions = { baseDelayMs: 0, maxDelayMs: 0 };

/** Fails every call with `error` and counts the calls. */
function failing(error: () => Error): { provider: ModelProvider; sent: () => number } {
  let sent = 0;
  return {
    sent: () => sent,
    provider: {
      id: "fixture",
      supports: ["text"],
      async generate() {
        sent += 1;
        throw error();
      },
      async *stream() {
        sent += 1;
        throw error();
        yield undefined as never;
      },
    },
  };
}
const refused = (): Error => new ModelProviderHttpError("rate limited", 429, 1);

/** Waits for a call that fails, with every wait between its attempts skipped. */
async function finished(call: Promise<unknown>): Promise<void> {
  const end = call.catch(() => undefined);
  await vi.runAllTimersAsync();
  await end;
}

async function sentFor(
  options: Parameters<typeof retrySocietyCalls>[1],
  how: "generate" | "stream",
  inside: boolean,
  chat: ModelRetryOptions = {},
  error = refused,
): Promise<number> {
  const { provider, sent } = failing(error);
  const wrapped = retrySocietyCalls(
    createRetryingModelProvider(provider, withRefusedRetry({ ...quick, maxRetries: 3, ...chat })),
    options,
  );
  const call = async (): Promise<void> => {
    if (how === "generate") return void (await wrapped.generate(request));
    for await (const _event of wrapped.stream!(request)) void _event;
  };
  await finished(inside ? withSocietyModelRetry(call) : call());
  return sent();
}

describe("a society's calls on a provider that already sends a refused call again", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const how of ["generate", "stream"] as const) {
    it(`${how}: six more times inside a society without a count, the provider's own three outside`, async () => {
      expect(await sentFor({}, how, true)).toBe(1 + SOCIETY_MODEL_RETRIES);
      expect(await sentFor({}, how, false)).toBe(4);
    });
    it(`${how}: exactly the count the user set, never both counts multiplied`, async () => {
      expect(await sentFor({ maxRetries: 1 }, how, true)).toBe(2);
      expect(await sentFor({ maxRetries: 9 }, how, true)).toBe(10);
    });
  }

  it("a provider that does not retry stays as it is", async () => {
    const { provider, sent } = failing(refused);
    expect(retrySocietyCalls(provider, { maxRetries: 0 })).toBe(provider);
    await withSocietyModelRetry(() => provider.generate(request)).catch(() => undefined);
    expect(sent()).toBe(1);
  });

  it("what may be sent again is the provider's own rule", async () => {
    const odd = (): Error => new ModelProviderHttpError("odd but safe", 500);
    const own: ModelRetryOptions = {
      isAdditionalReplaySafe: (error) => /odd but safe/.test(String(error)),
    };
    expect(await sentFor({}, "generate", true, {}, odd)).toBe(1);
    const { provider, sent } = failing(odd);
    const wrapped = retrySocietyCalls(
      createRetryingModelProvider(provider, { ...quick, ...own }),
      {},
    );
    await finished(withSocietyModelRetry(() => wrapped.generate(request)));
    expect(sent()).toBe(1 + SOCIETY_MODEL_RETRIES);
  });

  it("tells of each wait and of its end", async () => {
    const seen: string[] = [];
    await sentFor(
      {
        maxRetries: 2,
        onRetry: ({ attempt }) => seen.push(`wait ${attempt}`),
        onRetryResume: ({ attempt }) => seen.push(`sent ${attempt}`),
      },
      "generate",
      true,
    );
    expect(seen).toEqual(["wait 1", "sent 1", "wait 2", "sent 2"]);
  });
});

describe("a society's call whose quota passes in seconds", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const said = "You exceeded your current quota, please check your plan and billing details.";
  const lineMode = async (error: () => Error): Promise<number> => {
    const { provider, sent } = failing(error);
    const retrying = societyCallProvider(provider, {});
    await finished(withSocietyModelRetry(async () => retrying()!.generate(request)));
    return sent();
  };
  const fullScreen = (error: () => Error): Promise<number> =>
    sentFor(
      {},
      "generate",
      true,
      chatModelRetryOptions({ ...quick, maxRetries: 3 }, "fixed"),
      error,
    );

  for (const [name, count] of Object.entries({ "line mode": lineMode, "full screen": fullScreen }))
    it(`${name}: is sent again, one with the code of an empty account is not`, async () => {
      // Line mode goes on after these, until the limit had its minute; the full screen of this test has no such wait.
      expect(await count(() => new ModelProviderHttpError(said, 429, 2_000))).toBeGreaterThanOrEqual(
        1 + SOCIETY_MODEL_RETRIES,
      );
      expect(
        await count(() => new ModelProviderHttpError(`insufficient_quota ${said}`, 429, 2_000)),
      ).toBe(1);
    });
});

describe("a society's call on an account whose plan is used up", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("full screen: is sent once, and again when the plan resets within a minute", async () => {
    const resetsIn = (seconds: number) => (): Error =>
      new ModelProviderHttpError(
        `failed: 429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":${seconds}}}`,
        429,
      );
    const chat = chatModelRetryOptions({ ...quick, maxRetries: 3 }, "fixed");
    for (const how of ["generate", "stream"] as const) {
      expect(await sentFor({}, how, true, chat, resetsIn(3600)), how).toBe(1);
      expect(await sentFor({ maxRetries: 9 }, how, true, chat, resetsIn(3600)), how).toBe(1);
      expect(await sentFor({}, how, false, chat, resetsIn(3600)), how).toBe(1);
      expect(await sentFor({}, how, true, chat, resetsIn(20)), how).toBe(1 + SOCIETY_MODEL_RETRIES);
      expect(await sentFor({}, how, true, chat, refused), how).toBe(1 + SOCIETY_MODEL_RETRIES);
    }
  });
  it("line mode: is asked once", async () => {
    const plan = () =>
      new ModelProviderHttpError(
        'failed: 429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}',
        429,
      );
    const { provider, sent } = failing(plan);
    const society = societyCallProvider(provider, {});
    await expect(
      withSocietyModelRetry(async () => await society()!.generate(request)),
    ).rejects.toThrow("usage limit");
    expect(sent()).toBe(1);
  });
});
