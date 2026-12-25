import { ChatCompletionsCompatibleProvider, type ModelRequest } from "@omega/core";
import { describe, expect, it } from "vitest";
import { isCredentialQuotaExhaustion, isSpentAccount } from "../providers/quota-failover.js";
import { isTransientChatError } from "./retry-policy.js";

const REQUEST = {
  agent: { id: "a", name: "A", instructions: "x", model: "m", tools: [] },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
} as unknown as ModelRequest;

const kind = (error: unknown) => ({
  again: isTransientChatError(error),
  credit: isCredentialQuotaExhaustion(error),
  spent: isSpentAccount(error),
});

describe("a model's answer with status 200 that is a few plain words", () => {
  it.each([
    ["overloaded", true, false],
    ["unavailable 503", true, false],
    ["rate limit per minute", true, false],
    ["insufficient_quota", false, true],
    ["out of credit 429", false, true],
    ["out of credits 429", false, true],
    ["model not supported", false, false],
    ["model_not_found 503", false, false],
    ["plan limit: 429", false, true],
    ["busy", false, false],
  ])("%s", async (words, again, credit) => {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "r",
      model: "m",
      apiKey: "made-up-value",
      baseUrl: "https://r.example.test/v1",
      fetch: async () => new Response(words),
    });
    const error = await provider.generate(REQUEST).catch((reason: unknown) => reason);
    expect(kind(error)).toMatchObject({ again, credit });
    // The same as for the parser's own error, which quotes the words.
    let parser: unknown;
    try {
      JSON.parse(words);
    } catch (reason) {
      parser = reason;
    }
    expect(kind(error)).toEqual(kind(parser));
  });
});
