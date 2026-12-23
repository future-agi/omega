import { describe, expect, it } from "vitest";
import { createRetryingModelProvider, ModelProviderHttpError } from "@omega/core";
import { isTransientChatError, isTransientChatErrorForRetryWindow } from "./retry-policy.js";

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
    ["Gemini, per day", 429, gemini(DAY, "Please retry in 22.5s.")]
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
    ["Groq", error("Rate limit reached for model `x` on tokens per day (TPD): Limit 100000, Used 99999. Please try again in 7m12s. Need more tokens? Upgrade at https://console.groq.com/settings/billing", "rate_limit_exceeded")],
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
