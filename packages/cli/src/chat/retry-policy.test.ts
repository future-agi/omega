import { describe, expect, it } from "vitest";
import { createProviderFromModel, createRetryingModelProvider, markModelTransportFinal, ModelProviderHttpError } from "@omega/core";
import { isTransientChatError, isTransientChatErrorForRetryWindow, modelRetryOption } from "./retry-policy.js";

describe("a plan that is used up until it resets", () => {
  const reply = '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","plan_type":"plus","resets_in_seconds":3600}}';
  const refused = Object.assign(new Error(`Model provider m failed: 429 ${reply}`), { status: 429, retryable: true });

  it("is not asked again", () => {
    expect(isTransientChatError(refused)).toBe(false);
    expect(isTransientChatError(new Error("model provider failed", { cause: refused }))).toBe(false);
  });

  it("is waited for by --retry-window, also after a retry wrapper gave up on it", () => {
    expect(isTransientChatErrorForRetryWindow(refused)).toBe(true);
    expect(isTransientChatErrorForRetryWindow(markModelTransportFinal(Object.assign(new Error(refused.message), { status: 429 })))).toBe(true);
    // An answer that had begun: no refusal, so it is not sent again.
    expect(isTransientChatErrorForRetryWindow(markModelTransportFinal(new Error("The usage limit has been reached")))).toBe(false);
    expect(isTransientChatErrorForRetryWindow(markModelTransportFinal(Object.assign(new Error("The usage limit has been reached"), { retryable: true })))).toBe(false);
  });

  it("is asked again when the answer says that it resets within a minute", () => {
    const resetsIn = (seconds: number, retryAfterMs?: number) =>
      Object.assign(new Error(refused.message.replace("3600", String(seconds))), { status: 429, retryable: true, retryAfterMs });
    expect(isTransientChatError(resetsIn(60))).toBe(true);
    expect(isTransientChatError(new Error("429 The usage limit has been reached", { cause: resetsIn(2) }))).toBe(true);
    expect(isTransientChatError(resetsIn(61))).toBe(false);
    // The header is the provider's answer to "when again"; it goes before the body.
    expect(isTransientChatError(resetsIn(2, 3_600_000))).toBe(false);
  });

  it("is asked once by a model provider that brings its own retry; a rate limit is still asked again", async () => {
    const asked = async (type: string, maxRetries: number | undefined, env: NodeJS.ProcessEnv = {}) => {
      let calls = 0;
      const provider = createProviderFromModel("openai:gpt-4o-mini", {
        env: { OPENAI_API_KEY: "stand-in", ...env },
        ...modelRetryOption(maxRetries, env),
        fetch: (async () => {
          calls += 1;
          return Response.json({ error: { type, message: "refused" } }, { status: 429, headers: type === "usage_limit_reached" ? {} : { "retry-after": "0" } });
        }) as typeof fetch,
      });
      await expect(provider.generate({ messages: [{ role: "user", content: "hi" }] } as never)).rejects.toThrow("refused");
      return calls;
    };
    expect(await asked("usage_limit_reached", undefined)).toBe(1);
    expect(await asked("usage_limit_reached", 2)).toBe(1);
    expect(await asked("rate_limit_exceeded", 2)).toBe(3);
    expect(await asked("rate_limit_exceeded", 0)).toBe(1);
    expect(await asked("rate_limit_exceeded", undefined, { OMEGA_MODEL_RETRY: "off" })).toBe(1);
  });

  it("is told apart from a rate limit, which is asked again", () => {
    expect(isTransientChatError(Object.assign(new Error("Model provider m failed: 429 Rate limit reached for m"), { status: 429 }))).toBe(true);
  });
});

describe("errors the model retry wrapper already ruled on", () => {
  it("are never re-run by the turn loop, even when they look transient", async () => {
    const refused = Object.assign(new Error("429 slow down"), { status: 429, replaySafe: true, retryable: true });
    expect(isTransientChatError(refused)).toBe(true);
    const wrapped = createRetryingModelProvider(
      { id: "x", supports: ["text"], async generate() { throw refused; } },
      { maxRetries: 1, sleep: async () => {} }
    );
    const thrown = await wrapped.generate({ agent: {}, messages: [], tools: [], modalities: ["text"] } as never).catch((e: unknown) => e);
    expect(isTransientChatError(thrown)).toBe(false);
  });
});

describe("a model the account cannot use", () => {
  it("is not re-run, even when the provider answers 503", () => {
    const unavailable = Object.assign(new Error('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}'), { status: 503 });
    expect(isTransientChatError(unavailable)).toBe(false);
    expect(isTransientChatError(new Error("wrapped", { cause: unavailable }))).toBe(false);
    // A plain 503 is still a transient outage.
    expect(isTransientChatError(Object.assign(new Error("Model provider proxy failed: 503 Service Unavailable"), { status: 503 }))).toBe(true);
  });

  it("is not a proxy whose whole credential pool is cooling down: that 503 is still re-run", () => {
    const cooling = Object.assign(new Error('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: no auth available","type":"server_error"}}'), { status: 503 });
    expect(isTransientChatError(cooling)).toBe(true);
  });
});

describe("an account without credit or quota", () => {
  const refused = (status: number, body: unknown) =>
    new ModelProviderHttpError(`Model provider x failed: ${status} ${JSON.stringify(body)}`, status);
  const error = (message: string, code: string) => ({ error: { message, code } });
  const gemini = (quotaId: string, end: string) => ({
    error: {
      code: 429,
      message: `You exceeded your current quota, please check your plan and billing details. ${end}`,
      status: "RESOURCE_EXHAUSTED",
      details: [{ violations: [{ quotaId }] }]
    }
  });
  const HARD = "Billing hard limit has been reached";
  const LOW = "Your credit balance is too low to access the Anthropic API.";
  const DAY = "GenerateRequestsPerDayPerProjectPerModel-FreeTier";
  const MINUTE = "GenerateRequestsPerMinutePerProjectPerModel-FreeTier";

  it.each([
    ["OpenAI, quota", 429, error("You exceeded your current quota, please check your plan.", "insufficient_quota")],
    ["OpenAI, billing limit", 429, error(HARD, "billing_hard_limit_reached")],
    ["Anthropic, balance", 429, error(LOW, "rate_limit_error")],
    ["OpenRouter, credits", 402, error("Insufficient credits. Add more to continue.", "402")],
    ["DeepSeek, balance", 402, error("Insufficient Balance", "invalid_request_error")],
    ["OpenAI, billing not active", 429, error("Your account is not active, please check your billing details on our website.", "billing_not_active")],
    ["Moonshot, quota", 429, error("Your account is suspended, please check your plan and billing details", "exceeded_current_quota_error")],
    ["Z.ai, balance", 429, error("Insufficient balance or no resource package. Please recharge.", "1113")],
    ["xAI, credits", 429, error("Your team has either used all available credits or reached its monthly spending limit.", "resource-exhausted")],
    ["Gemini, per day", 429, gemini(DAY, "Please retry in 22.5s.")],
    ["Groq, per day", 429, error("Rate limit reached for model `x` on tokens per day (TPD): Limit 100000, Used 99999. Please try again in 7m12s. Need more tokens? Upgrade at https://console.groq.com/settings/billing", "rate_limit_exceeded")]
  ])("is not asked again: %s", (_name, status, body) => {
    const spent = refused(status, body);
    expect(isTransientChatError(spent)).toBe(false);
    expect(isTransientChatError(new Error("wrapped", { cause: spent }))).toBe(false);
    expect(isTransientChatError(Object.assign(new Error(spent.message), { status, retryable: true }))).toBe(false);
  });

  it.each([
    ["OpenAI", error("Rate limit reached for requests per min (RPM): Limit 3. Please try again in 20s. You can increase your rate limit by adding a payment method at https://platform.openai.com/account/billing.", "rate_limit_exceeded")],
    ["Anthropic", error("This request would exceed your organization's rate limit of 50 requests per minute.", "rate_limit_error")],
    ["Qwen, tokens per minute", error("You exceeded your current quota, please check your plan and billing details. Read https://help.aliyun.com/zh/model-studio/error-code#token-limit", "insufficient_quota")],
    ["Qwen, allocated quota", error("Allocated quota exceeded, please increase your quota limit.", "insufficient_quota")],
    ["Groq, tokens per minute", error("Rate limit reached for model `x` on tokens per minute (TPM): Limit 6000, Used 5999. Please try again in 7.2s. Need more tokens? Upgrade at https://console.groq.com/settings/billing", "rate_limit_exceeded")],
    ["Cerebras", error("Tokens per minute limit exceeded - too many tokens processed.", "token_quota_exceeded")],
    ["Moonshot, overloaded", error("The engine is currently overloaded, please try again later", "engine_overloaded_error")],
    ["Moonshot", error("Your account reached organization max RPM: 3, please try again after 1 seconds", "rate_limit_reached_error")],
    ["Gemini, per minute", gemini(MINUTE, "Please retry in 34.07s.")],
    ["Gemini, a wait and no period", gemini("", "Please retry in 34.07s.")]
  ])("is not a plain rate limit, which is asked again: %s", (_name, body) => {
    expect(isTransientChatError(refused(429, body))).toBe(true);
  });

  it("is told from a limit that passes by a wait of up to five minutes, unless the text is clear", () => {
    const said = "You exceeded your current quota, please check your plan and billing details.";
    const asked = (text: string, wait?: number, status = 429) =>
      isTransientChatError(new ModelProviderHttpError(`Model provider x failed: ${status} ${text}`, status, wait));
    for (const wait of [0, 2_000, 300_000]) expect(asked(said, wait), String(wait)).toBe(true);
    for (const wait of [undefined, 300_001]) expect(asked(said, wait), String(wait)).toBe(false);
    for (const clear of [
      "insufficient_quota",
      "billing_hard_limit_reached",
      "Your credit balance is too low",
      "Insufficient balance",
      DAY
    ])
      expect(asked(`${said} ${clear}`, 2_000), clear).toBe(false);
    expect(asked(said, 2_000, 402)).toBe(false);
  });

  it("is not asked again inside --retry-window either", () => {
    expect(isTransientChatErrorForRetryWindow(refused(429, error("No quota", "insufficient_quota")))).toBe(false);
    expect(isTransientChatErrorForRetryWindow(refused(429, error("Rate limit reached", "rate_limit_exceeded")))).toBe(true);
  });
});
