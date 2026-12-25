import { describe, expect, it } from "vitest";
import { modelListPrice } from "../model-list-prices.js";
import { BUILTIN_ENDPOINTS } from "./builtin-providers.js";
import { openAiApiRefusesTemperature } from "./transport-flags.js";

/**
 * Model ids their vendor has shut down. A built-in default that names one fails on every call with a
 * 404, so `omega chat --backend <vendor>` and a bare `<vendor>:` route break for everyone who leaves
 * the model out. Refused live on 2026-10-09 (HTTP 404, model not found): Groq `llama-3.3-70b-versatile`,
 * xAI `grok-2-latest`, Fireworks `accounts/fireworks/models/llama-v3p3-70b-instruct`. The other entries
 * come from the vendors' own lists: Groq's deprecations page and its model list (no `llama-3.1-8b-instant`,
 * `qwen/qwen3.6-27b`), xAI's model list (grok-4 family only), and the Cerebras models.dev entry
 * (gpt-oss-120b, gemma-4-31b, zai-glm-4.7).
 */
const SHUT_DOWN: Readonly<Record<string, readonly string[]>> = {
  // Groq's deprecations page: shut down on 2026-08-16 (free and Developer tiers).
  groq: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "qwen/qwen3.6-27b"],
  // xAI serves the grok-4 family only.
  xai: ["grok-2-latest", "grok-2", "grok-beta"],
  // Fireworks no longer deploys Llama 3.3 70B serverless, and gpt-oss-120b's page says "Serverless Not supported".
  fireworks: ["accounts/fireworks/models/llama-v3p3-70b-instruct", "accounts/fireworks/models/gpt-oss-120b"],
  // Cerebras: not in its models.dev entry of 2026-10-02 (no key here to ask it directly).
  cerebras: ["llama-3.3-70b", "llama3.1-8b"],
  // The rest are from the vendors' model lists and retirement pages, read 2026-12-23.
  // DeepSeek: both names were discontinued on 2026-07-24.
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
  // Moonshot: K2 models are closed to new accounts since 2026-10-31 and end for everyone in December 2026.
  moonshot: ["kimi-k2-0711-preview", "kimi-k2-0905-preview", "kimi-k2-turbo-preview", "kimi-k2-thinking", "kimi-k2.5", "kimi-k2.6"],
  // NVIDIA: gone from GET https://integrate.api.nvidia.com/v1/models.
  nvidia: ["meta/llama-3.3-70b-instruct"],
  // Together: removed from serverless on 2026-10-22 and 2026-12-09.
  together: ["meta-llama/Llama-3.3-70B-Instruct-Turbo", "openai/gpt-oss-120b"],
  // Upstage: the last solar-pro2 version ended on 2026-10-30, and the API no longer lists the name.
  upstage: ["solar-pro2"],
  // Sarvam: removed, "Use sarvam-105b".
  sarvam: ["sarvam-30b", "sarvam-m"],
  // SambaNova: removed on 2026-11-17.
  sambanova: ["Meta-Llama-3.3-70B-Instruct"],
  // Doubleword: retired on 2026-10-30, "Recommended replacement: DeepSeek V4 Flash 0731".
  doubleword: ["openai/gpt-oss-20b"],
  // OpenAI's deprecations page: shut down on 2027-01-14.
  openai: ["gpt-4o"],
  openrouter: ["openai/gpt-4o-mini"],
  apertis: ["gpt-4o-mini"],
  // Alibaba's retirement page: planned for 2027-03-01.
  qwen: ["qwen-max"],
  // Anthropic retired Claude Sonnet 4.5 on 2026-11-30.
  poe: ["Claude-Sonnet-4.5"]
};

describe("built-in default models", () => {
  it("no endpoint defaults to a model its vendor has shut down", () => {
    const stale = BUILTIN_ENDPOINTS.filter((endpoint) => SHUT_DOWN[endpoint.providerId]?.includes(endpoint.defaultModel ?? ""))
      .map((endpoint) => `${endpoint.providerId}/${endpoint.id}: ${endpoint.defaultModel}`);
    expect(stale).toEqual([]);
  });

  it("the first-party defaults are the vendors' newest models, and Omega knows their price and what they refuse", () => {
    const defaults = Object.fromEntries(BUILTIN_ENDPOINTS.map((endpoint) => [`${endpoint.providerId}/${endpoint.id}`, endpoint.defaultModel]));
    expect(defaults).toMatchObject({
      "openai/api": "gpt-6.2-sol", "openai/codex": "gpt-6-luna", "anthropic/api": "claude-opus-5-6", "openrouter/api": "openai/gpt-6-luna", "apertis/api": "gpt-6-luna",
      "qwen/api": "qwen4-max", "zai/api": "glm-5.3-flashx", "poe/api": "claude-sonnet-5.5"
    });
    expect(modelListPrice("openai:gpt-6.2-sol")).toMatchObject({ inputPerMillionUsd: 2, outputPerMillionUsd: 10 });
    expect(modelListPrice("anthropic:claude-opus-5-6")).toMatchObject({ inputPerMillionUsd: 4, outputPerMillionUsd: 20 });
    expect(openAiApiRefusesTemperature("gpt-6.2-sol")).toBe(true); // OpenAI answers 400 to a temperature
  });

  it("every endpoint names a default model", () => {
    const missing = BUILTIN_ENDPOINTS.filter((endpoint) => typeof endpoint.defaultModel !== "string" || endpoint.defaultModel.trim() === "")
      .map((endpoint) => `${endpoint.providerId}/${endpoint.id}`);
    expect(missing).toEqual([]);
  });
});
