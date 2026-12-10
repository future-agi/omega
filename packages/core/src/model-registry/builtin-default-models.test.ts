import { describe, expect, it } from "vitest";
import { BUILTIN_ENDPOINTS } from "./builtin-providers.js";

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
  // Fireworks no longer deploys Llama 3.3 70B serverless.
  fireworks: ["accounts/fireworks/models/llama-v3p3-70b-instruct"],
  // Cerebras: not in its models.dev entry of 2026-10-02 (no key here to ask it directly).
  cerebras: ["llama-3.3-70b", "llama3.1-8b"]
};

describe("built-in default models", () => {
  it("no endpoint defaults to a model its vendor has shut down", () => {
    const stale = BUILTIN_ENDPOINTS.filter((endpoint) => SHUT_DOWN[endpoint.providerId]?.includes(endpoint.defaultModel ?? ""))
      .map((endpoint) => `${endpoint.providerId}/${endpoint.id}: ${endpoint.defaultModel}`);
    expect(stale).toEqual([]);
  });

  it("every endpoint names a default model", () => {
    const missing = BUILTIN_ENDPOINTS.filter((endpoint) => typeof endpoint.defaultModel !== "string" || endpoint.defaultModel.trim() === "")
      .map((endpoint) => `${endpoint.providerId}/${endpoint.id}`);
    expect(missing).toEqual([]);
  });
});
