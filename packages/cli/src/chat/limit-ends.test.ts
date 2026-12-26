import { createProviderFromModel, modelProviderHttpError } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  atMoment,
  forHowLong,
  limitEndIn,
  limitWaitMs,
  namedWaitMs,
  untilMoment,
} from "./asked-wait.js";
import {
  decorateTurnError,
  formatProviderUsageStatus,
  providerUsageStatusFromError,
} from "./auth-error-hint.js";
import { endedAccess } from "./ended-access.js";
import { buildOneShotTurnFailure, classifyOneShotTurnFailure } from "./one-shot-turn-failure.js";
import { isPlanUsedUp, isTransientChatError } from "./retry-policy.js";
import { writeOneShotFailureForScript } from "./script-failure-text.js";

/** 12:00 on 15 June 2026, a Monday, on the clock of the computer that runs the test. */
const NOON = new Date(2026, 5, 15, 12, 0).getTime();
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 5, day, hour, minute).getTime();
const HALF_PAST_TWO = at(15, 14, 30);
const inSeconds = (moment: number) => String(moment / 1000);

interface Answer {
  readonly vendor: string;
  readonly plan?: true;
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body: unknown;
}

const claudePlan = (claim: string, reset: number, more: Record<string, string> = {}): Answer => ({
  vendor: "anthropic",
  plan: true,
  headers: {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": claim,
    "anthropic-ratelimit-unified-reset": inSeconds(reset),
    ...more,
  },
  body: {
    type: "error",
    error: {
      type: "rate_limit_error",
      message: "This request would exceed your account's rate limit. Please try again later.",
    },
  },
});
const chatGptPlan = (when: Record<string, unknown>): Answer => ({
  vendor: "openai-chatgpt",
  plan: true,
  body: {
    error: { type: "usage_limit_reached", message: "The usage limit has been reached", ...when },
  },
});
const gemini = (quotaId: string, retryDelay: string): Answer => ({
  vendor: "google",
  body: {
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: `You exceeded your current quota, please check your plan and billing details. Please retry in ${retryDelay}.`,
      details: [
        { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId }] },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay },
      ],
    },
  },
});
const anthropicMonth = (message: string, status = 429): Answer => ({
  vendor: "anthropic",
  status,
  body: {
    type: "error",
    error: { type: status === 429 ? "rate_limit_error" : "invalid_request_error", message },
  },
});

async function read({ vendor, plan, status = 429, headers = {}, body }: Answer, now = NOON) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const error = await modelProviderHttpError(vendor, new Response(text, { status, headers }));
  const sent = { vendor, source: "store", ...(plan ? { authMode: "oauth" } : {}) } as const;
  const ended = endedAccess(
    error,
    sent as unknown as Parameters<typeof endedAccess>[1],
    { model: "m", provider: vendor, env: {} } as unknown as Parameters<typeof endedAccess>[2],
    now,
  );
  return { error, ended };
}

/** The clock of the test stands at {@link NOON}: what a header names is measured when the answer comes. */
const atNoon = async <T>(run: () => Promise<T>): Promise<T> => {
  const { now } = Date;
  Date.now = () => NOON;
  try {
    return await run();
  } finally {
    Date.now = now;
  }
};

describe("a limit that is used up, as each provider tells of it", () => {
  const answers: readonly [string, Answer, string][] = [
    [
      "a Claude plan, 5 hours",
      claudePlan("five_hour", HALF_PAST_TWO),
      "Your Claude plan is used up until 14:30.",
    ],
    [
      "a Claude plan that names a wait too",
      claudePlan("five_hour", HALF_PAST_TWO, { "retry-after": "9000" }),
      "Your Claude plan is used up until 14:30.",
    ],
    [
      "a Claude plan, the week",
      claudePlan("seven_day", at(18, 9)),
      "Your Claude plan is used up until Thursday at 09:00.",
    ],
    [
      "a Claude plan, the week of one kind of model",
      claudePlan("seven_day_opus", at(16, 9)),
      "Your Claude plan is used up for this model until tomorrow at 09:00.",
    ],
    [
      "a ChatGPT plan that names the moment",
      chatGptPlan({ resets_at: HALF_PAST_TWO / 1000, limit_window_minutes: 300 }),
      "Your ChatGPT plan is used up until 14:30.",
    ],
    [
      "a ChatGPT plan that names the seconds",
      chatGptPlan({ resets_in_seconds: 9000 }),
      "Your ChatGPT plan is used up until 14:30.",
    ],
    ["a ChatGPT plan without a time", chatGptPlan({}), "Your ChatGPT plan is used up."],
    [
      "Gemini's day",
      gemini("GenerateRequestsPerDayPerProjectPerModel-FreeTier", "9000s"),
      "Your Google limit is used up until 14:30.",
    ],
    [
      "OpenRouter's day",
      {
        vendor: "openrouter",
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(HALF_PAST_TWO) },
        body: { error: { message: "Rate limit exceeded: free-models-per-day.", code: 429 } },
      },
      "Your OpenRouter limit is used up until 14:30.",
    ],
    [
      "OpenRouter's day, told in the body",
      {
        vendor: "openrouter",
        body: {
          error: {
            message: "Rate limit exceeded: free-models-per-day.",
            code: 429,
            metadata: { headers: { "X-RateLimit-Reset": String(HALF_PAST_TWO) } },
          },
        },
      },
      "Your OpenRouter limit is used up until 14:30.",
    ],
    [
      "the month of an Anthropic key",
      anthropicMonth(
        "You have reached your API usage limits: your organization has crossed its monthly API usage threshold. You will regain access on 2026-07-01 at 00:00 UTC.",
      ),
      `Your Anthropic limit is used up ${untilMoment(Date.UTC(2026, 6, 1), NOON)}.`,
    ],
    [
      "a spending limit that the person set at Anthropic",
      anthropicMonth(
        "You have reached your specified API usage limits. You will regain access on 2026-07-01 at 00:00 UTC.",
        400,
      ),
      `Your Anthropic limit is used up ${untilMoment(Date.UTC(2026, 6, 1), NOON)}.`,
    ],
    [
      "GitHub Copilot's month",
      {
        vendor: "github-copilot",
        plan: true,
        headers: { "x-ratelimit-exceeded": "quota_exceeded", "retry-after": String(16 * 86_400) },
        body: "quota exceeded",
      },
      "Your GitHub Copilot plan is used up until 1 July.",
    ],
    [
      "the budget of a key at the gateway",
      {
        vendor: "gateway",
        status: 402,
        body: {
          error: {
            type: "payment_required",
            code: "agent_key_budget_exhausted",
            message: "This API key has spent its daily budget ($5.00).",
            metadata: { resets_at: new Date(HALF_PAST_TWO).toISOString() },
          },
        },
      },
      "Your Omega Gateway limit is used up until 14:30.",
    ],
    [
      "a provider that only sends Retry-After",
      {
        vendor: "groq",
        headers: { "retry-after": "9000" },
        body: { error: { message: "Slow down." } },
      },
      "Your Groq limit is used up until 14:30.",
    ],
  ];

  it.each(answers)("says until when: %s", async (_name, answer, sentence) => {
    const { error, ended } = await atNoon(() => read(answer));
    expect(ended?.sentence).toBe(sentence);
    expect(await atNoon(async () => isTransientChatError(error))).toBe(false);
  });

  it("does not ask again while the limit lasts, and remembers only the end of a whole plan", async () => {
    const plan = await atNoon(() => read(claudePlan("five_hour", HALF_PAST_TWO)));
    expect(await atNoon(async () => isPlanUsedUp(plan.error))).toBe(true);
    expect(plan.ended?.mark).toEqual({ why: "plan used up", until: HALF_PAST_TWO });
    for (const answer of [claudePlan("seven_day_opus", at(16, 9)), answers[8]![1]]) {
      const { ended } = await atNoon(() => read(answer));
      expect(ended?.mark).toBeUndefined();
      expect(ended?.until).toBeGreaterThan(NOON);
    }
  });

  it.each([
    ["Gemini's minute", gemini("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "30s")],
    [
      "an Anthropic key's minute",
      {
        vendor: "anthropic",
        headers: {
          "retry-after": "20",
          "anthropic-ratelimit-tokens-reset": "2026-06-15T23:00:00Z",
        },
        body: {
          error: { type: "rate_limit_error", message: "over 30,000 input tokens per minute" },
        },
      },
    ],
    [
      "a Claude plan that is only busy",
      claudePlan("five_hour", HALF_PAST_TWO, {
        "anthropic-ratelimit-unified-status": "allowed",
        "retry-after": "20",
      }),
    ],
    [
      "a reset that is not the end of the limit that was hit",
      {
        vendor: "openrouter",
        headers: { "x-ratelimit-remaining": "12", "x-ratelimit-reset": String(HALF_PAST_TWO) },
        body: { error: { message: "Too many requests", code: 429 } },
      },
    ],
    [
      "a busy provider that names a long wait",
      {
        vendor: "anthropic",
        status: 529,
        headers: { "retry-after": "600" },
        body: { error: { type: "overloaded_error", message: "Overloaded" } },
      },
    ],
  ] satisfies readonly [string, Answer][])(
    "stays a limit that passes: %s",
    async (_name, answer) => {
      const { ended } = await atNoon(() => read(answer));
      expect(ended).toBeUndefined();
    },
  );

  it("says until when for a budget at the gateway, on the gateway's own route", async () => {
    const refuse = (code: string, resets_at: string | null) => async () =>
      Response.json(
        { error: { type: "payment_required", code, message: "spent", metadata: { resets_at } } },
        { status: 402 },
      );
    const ask = async (fetch: () => Promise<Response>) => {
      const env = {
        AGENTCC_API_KEY: "sk-agentcc-limit-ends-fixture",
        AGENTCC_BASE_URL: "https://gateway.example.invalid/v1",
      };
      const model = "futureagi:openai/gpt-4o-mini";
      const provider = createProviderFromModel(model, { env, fetch, retry: false });
      const error: unknown = await provider
        .generate({
          agent: { id: "a", name: "a", instructions: "", model },
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          modalities: ["text"],
        })
        .catch((caught: unknown) => caught);
      const sent = { vendor: "gateway", source: "store" } as unknown as Parameters<
        typeof endedAccess
      >[1];
      return endedAccess(
        error,
        sent,
        { model, provider: "gateway", env: {} } as unknown as Parameters<typeof endedAccess>[2],
        NOON,
      );
    };
    const end = new Date(HALF_PAST_TWO).toISOString();
    expect((await atNoon(() => ask(refuse("agent_key_budget_exhausted", end))))?.sentence).toBe(
      "Your Omega Gateway limit is used up until 14:30.",
    );
    expect((await atNoon(() => ask(refuse("agent_budget_exhausted", null))))?.sentence).toBe(
      "Your Omega Gateway account has no quota or credit left.",
    );
  });

  it("is used up from where a retry no longer waits for it", async () => {
    const limited = (seconds: number): Answer => ({
      vendor: "groq",
      headers: { "retry-after": String(seconds) },
      body: { error: { message: "Slow down." } },
    });
    expect((await atNoon(() => read(limited(60)))).ended).toBeUndefined();
    expect((await atNoon(() => read(limited(80)))).ended?.sentence).toBe(
      "Your Groq limit is used up until 12:02.",
    );
  });

  it("is told once to a person at a terminal, and to a script in its old words with the time beside them", async () => {
    const { error } = await atNoon(() => read(claudePlan("five_hour", HALF_PAST_TWO)));
    const run = (isTTY: boolean) => {
      const [out, beside] = [[] as string[], [] as string[]];
      const io = {
        stdout: { isTTY, write: (text: string) => out.push(text) > 0 },
        stderr: { write: (text: string) => beside.push(text) > 0 },
      };
      writeOneShotFailureForScript(io as never, {
        message: error.message,
        backend: "anthropic",
        model: "m",
        askedWaitMs: 9_000_000,
      });
      return [out.join(""), beside.join("")] as const;
    };
    const fix =
      "The plan of the anthropic account has reached its usage limit. It is used up for 2 hours 30 minutes. Wait that long";
    const [terminal, nothing] = run(true);
    expect(terminal).toContain(fix);
    expect(terminal).not.toContain("Wait a minute");
    expect(nothing).toBe("");
    const [script, beside] = run(false);
    expect(script).toContain("anthropic is rate-limiting or overloaded. Wait a minute");
    expect(script).not.toContain("Plan usage limit");
    expect(beside).toContain(fix);
    expect(forHowLong(3 * 86_400_000 + 3_600_000, NOON)).toBe("until Thursday at 13:00");
  });

  it("names the time in the failure of a chat where nobody is asked", async () => {
    const say = async (answer: Answer) => {
      const { error } = await read(answer);
      return decorateTurnError(error.message, providerUsageStatusFromError(error));
    };
    const plan = await atNoon(() => say(claudePlan("five_hour", HALF_PAST_TWO)));
    expect(plan).toContain("your provider plan's usage limit has been reached");
    expect(plan).toContain(
      "Fix: the limit of anthropic is used up until 14:30. Choose another model with /model, or send it again then.",
    );
    expect(plan).not.toContain("Allowance:"); // the time stands above
    const day = await atNoon(() => say(answers[8]![1]));
    expect(day).toContain("the limit of your provider account is used up");
    expect(day).not.toMatch(/a minute|\dZ/u);
  });
});

describe("a moment for a person", () => {
  it.each([
    [at(15, 14, 30), "until 14:30", "at 14:30"],
    [at(15, 14, 29) + 900, "until 14:29", "at 14:29"], // the same moment, counted a little later
    [at(15, 14, 29) + 4_000, "until 14:30", "at 14:30"],
    [at(16, 0), "until tomorrow at 00:00", "tomorrow at 00:00"],
    [at(21, 9), "until Sunday at 09:00", "on Sunday at 09:00"],
    [at(22, 9), "until 22 June at 09:00", "on 22 June at 09:00"],
    [at(24, 9), "until 24 June", "on 24 June"],
  ])("%i", (moment, until, on) => {
    expect(untilMoment(moment, NOON)).toBe(until);
    expect(atMoment(moment, NOON)).toBe(on);
  });

  it("stands in the allowance too", () => {
    expect(
      formatProviderUsageStatus({ remainingRequests: 0, resetAtMs: at(15, 14, 30) }, NOON),
    ).toBe("0 requests remaining · free again at 14:30");
    expect(formatProviderUsageStatus({ resetAtMs: NOON - 1 }, NOON)).toBe("free again now");
  });

  it("reads no time from an answer that is no refusal for a limit", () => {
    const error = Object.assign(new Error('failed: 500 {"error":{"resets_at":4102444800}}'), {
      status: 500,
    });
    expect(namedWaitMs(error, NOON)).toBe(0);
  });

  it("calls a server that is away for an hour busy, not used up", async () => {
    const { error } = await atNoon(() =>
      read({
        vendor: "anthropic",
        status: 503,
        headers: { "retry-after": "3600" },
        body: { error: { message: "Service unavailable" } },
      }),
    );
    expect(namedWaitMs(error, NOON)).toBe(3_600_000);
    expect(limitWaitMs(error, NOON)).toBe(0);
    expect(providerUsageStatusFromError(error, NOON)?.limitEndsAtMs).toBeUndefined();
    const failure = { message: error.message, backend: "anthropic", model: "m" } as const;
    expect(buildOneShotTurnFailure({ ...failure, askedWaitMs: 3_600_000 }).fix).toContain(
      "anthropic is rate-limiting or overloaded. The provider asks to wait 1 hour.",
    );
  });

  it("leaves a script the kinds that it reads, and tells a person of the limit", async () => {
    const words = "You have reached your specified API usage limits.";
    for (const [status, kind] of [
      [429, "rate-limit"],
      [400, "other"],
    ] as const) {
      const { message } = (await atNoon(() => read(anthropicMonth(words, status)))).error;
      expect(classifyOneShotTurnFailure(message, true)).toBe(kind);
      expect(classifyOneShotTurnFailure(message)).toBe("quota");
      const { fix } = buildOneShotTurnFailure({ message, backend: "anthropic", model: "m" });
      expect(fix).toContain(
        "The limit of the anthropic account is used up. Raise it with the provider",
      );
      expect(decorateTurnError(message)).toContain("Fix: raise the limit with your provider");
    }
  });

  it("names another model where only one kind of model is used up", async () => {
    const { error } = await atNoon(() => read(claudePlan("seven_day_opus", at(16, 9))));
    const { fix } = buildOneShotTurnFailure({
      message: error.message,
      backend: "anthropic",
      model: "m",
    });
    expect(fix).toContain("or use another model with --model");
  });

  it("takes only a whole date for the end of a limit, and one without a zone as UTC", () => {
    const end = (resets_at: string) => limitEndIn({ error: { resets_at } }, NOON);
    const moment = Date.UTC(2026, 5, 16, 9, 30);
    for (const text of [
      "2026-06-16T09:30:00Z",
      "2026-06-16 09:30:00",
      "2026-06-16T15:00:00.000+05:30",
      "2026-06-16T04:30-0500",
      "Tue, 16 Jun 2026 09:30:00 GMT",
      "2026-06-16 09:30 UTC",
    ])
      expect(end(text), text).toBe(moment);
    for (const text of ["soon 2027", "2027", "June 16", "2026-06-16", "16/06/2026 09:30", ""])
      expect(end(text), text).toBeUndefined();
  });

  it("takes the end of a used-up plan over a short wait beside it, and no wait of more than a year", async () => {
    const short = await atNoon(() =>
      read(claudePlan("five_hour", HALF_PAST_TWO, { "retry-after": "45" })),
    );
    expect(short.ended?.mark).toEqual({ why: "plan used up", until: HALF_PAST_TWO });
    const endless = await atNoon(() =>
      read({
        vendor: "groq",
        headers: { "retry-after": "99999999999" },
        body: { error: { message: "Slow down." } },
      }),
    );
    expect(namedWaitMs(endless.error, NOON)).toBe(0);
  });

  it("says one time for one moment, also when it is read twice", () => {
    expect(forHowLong(2 * 86_400_000 - 900, NOON + 1_000)).toBe(
      untilMoment(NOON + 2 * 86_400_000, NOON),
    );
  });

  it("reads the wait that a provider only says in words", async () => {
    const said = (words: string): Answer => ({
      vendor: "openai",
      body: { error: { message: `Rate limit reached. ${words}`, type: "requests" } },
    });
    const long = await atNoon(() => read(said("Please try again in 2h30m.")));
    expect(long.ended?.sentence).toBe("Your OpenAI limit is used up until 14:30.");
    expect(await atNoon(async () => isPlanUsedUp(long.error))).toBe(true);
    expect((await atNoon(() => read(said("Please try again in 20s.")))).ended).toBeUndefined();
  });

  /** The clock of the server that answers, when this computer's is `behind` ms behind it. */
  const date = (behind: number) => new Date(NOON + behind).toUTCString();
  const openRouter = (
    words: string,
    reset: number,
    headers: Record<string, string>,
    inHeader = false,
  ): Answer => ({
    vendor: "openrouter",
    headers: inHeader
      ? { ...headers, "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }
      : headers,
    body: {
      error: {
        message: `Rate limit exceeded: ${words}.`,
        code: 429,
        ...(inHeader ? {} : { metadata: { headers: { "X-RateLimit-Reset": String(reset) } } }),
      },
    },
  });

  it.each([7_000, 300_000, -40_000])(
    "asks again for a limit of a minute when the clock is %i ms behind",
    async (behind) => {
      for (const inHeader of [false, true]) {
        for (const words of ["free-models-per-min", "too many requests"]) {
          const answer = openRouter(
            words,
            NOON + behind + 59_500,
            { date: date(behind) },
            inHeader,
          );
          const { error, ended } = await atNoon(() => read(answer));
          expect(ended, words).toBeUndefined();
          expect(
            await atNoon(async () => [isPlanUsedUp(error), isTransientChatError(error)]),
          ).toEqual([false, true]);
          expect(namedWaitMs(error, NOON)).toBeLessThanOrEqual(60_000);
        }
      }
    },
  );

  it("tells the end of a long limit on the clock of this computer", async () => {
    const behind = 300_000;
    for (const inHeader of [false, true]) {
      const answer = openRouter(
        "free-models-per-day",
        HALF_PAST_TWO + behind,
        { date: date(behind) },
        inHeader,
      );
      const { error, ended } = await atNoon(() => read(answer));
      expect(ended?.sentence).toBe("Your OpenRouter limit is used up until 14:30.");
      const ends = providerUsageStatusFromError(error, NOON)?.limitEndsAtMs ?? 0;
      expect(Math.abs(ends - HALF_PAST_TWO)).toBeLessThan(2_000);
    }
    const plan = claudePlan("five_hour", HALF_PAST_TWO + behind, { date: date(behind) });
    expect((await atNoon(() => read(plan))).ended?.sentence).toContain("is used up until 14:30.");
  });

  it("never calls a limit used up that counts by the minute, and one named only in the body from 90 seconds on", async () => {
    const said = (message: string, more: object = {}): Answer => ({
      vendor: "openai",
      body: { error: { message, ...more } },
    });
    const isUsedUp = async (answer: Answer) => {
      const { error, ended } = await atNoon(() => read(answer));
      const isAskedOnce = await atNoon(async () => isPlanUsedUp(error));
      expect(ended === undefined, JSON.stringify(answer)).toBe(!isAskedOnce);
      return isAskedOnce;
    };
    for (const words of [
      "requests per min (RPM)",
      "tokens per min (TPM)",
      "tokens per minute",
      "TPM",
      "free-models-per-min",
    ])
      expect(
        await isUsedUp(said(`Limit reached on ${words}. Please try again in 1m45s.`)),
        words,
      ).toBe(false);
    for (const words of ["requests per day (RPD)", "tokens per day (TPD)", "requests"])
      expect(
        await isUsedUp(said(`Limit reached on ${words}. Please try again in 1m45s.`)),
        words,
      ).toBe(true);
    expect(
      await atNoon(async () =>
        isPlanUsedUp((await read(said("Too many", { resets_in_seconds: 75 }))).error),
      ),
    ).toBe(false);
    expect(await isUsedUp(said("Too many", { resets_in_seconds: 95 }))).toBe(true);
  });
});
