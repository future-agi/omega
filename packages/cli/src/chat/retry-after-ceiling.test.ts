import {
  createRetryingModelProvider,
  ModelProviderHttpError,
  type ModelProvider,
  type ModelRetryOptions,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { wrapCliModelRetry } from "../cli-model-retry.js";
import { chatModelRetryOptions } from "./chat-model-retry.js";
import { isPlanUsedUp, modelRetryOption } from "./retry-policy.js";

const NAME = "OMEGA_MODEL_MAX_RETRY_AFTER_MS";
/** A refusal whose `Retry-After` names two minutes. */
const refusal = (): Error =>
  Object.assign(new ModelProviderHttpError("Too many requests", 429, 120_000), {
    [Symbol.for("omega.model-error.named-wait")]: 120_000,
  });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("a longer wait for a rate limit in the chat", () => {
  const provider = (): ModelProvider => {
    let calls = 0;
    return {
      id: "limited",
      supports: ["text"],
      generate: async () => {
        calls += 1;
        if (calls === 1) throw refusal();
        return { content: "ok" };
      },
    };
  };
  const ask = async (wrapped: ModelProvider): Promise<string> => {
    vi.useFakeTimers();
    const answer = wrapped
      .generate({ agent: { id: "a" }, messages: [], tools: [] } as never)
      .then(({ content }) => String(content))
      .catch(() => "refused");
    await vi.advanceTimersByTimeAsync(200_000);
    vi.useRealTimers();
    return answer;
  };
  const ways: [string, () => ModelProvider][] = [
    [
      "the chat",
      () =>
        createRetryingModelProvider(provider(), chatModelRetryOptions({ maxRetries: 3 }, "fixed")),
    ],
    [
      "a gateway",
      () =>
        createRetryingModelProvider(provider(), {
          ...(modelRetryOption(undefined, process.env).retry as ModelRetryOptions),
          isAdditionalReplaySafe: () => true,
        }),
    ],
    ["a command", () => wrapCliModelRetry(provider(), process.env)],
  ];

  it.each(ways)(
    "%s gives up after a minute, and waits as long as the person says",
    async (_name, wrap) => {
      vi.stubEnv(NAME, undefined);
      expect(await ask(wrap())).toBe("refused");
      vi.stubEnv(NAME, "300000");
      expect(await ask(wrap())).toBe("ok");
    },
  );

  it("takes a limit that is waited out for no used-up plan, and a lower number changes nothing about that", () => {
    vi.stubEnv(NAME, undefined);
    expect(isPlanUsedUp(refusal())).toBe(true);
    vi.stubEnv(NAME, "300000");
    expect(isPlanUsedUp(refusal())).toBe(false);
    vi.stubEnv(NAME, "0");
    expect(isPlanUsedUp(refusal())).toBe(true);
  });
});
