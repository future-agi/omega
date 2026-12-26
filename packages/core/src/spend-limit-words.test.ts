import { describe, expect, it } from "vitest";
import {
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  type OmegaSpendBudgetPolicy,
} from "./spend-budget.js";
import { limitReached } from "./spend-limit-words.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const request: ModelRequest = {
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
};

/** A chat whose every call holds `input` tokens and uses `used`, at a dollar for a million tokens. */
function chat(policy: OmegaSpendBudgetPolicy, input: number, used: number) {
  let release: ((response: ModelResponse) => void) | undefined;
  let wait = false;
  const answer: ModelResponse = {
    content: "ok",
    usage: { inputTokens: used, outputTokens: 0, totalTokens: used },
  };
  const physical: ModelProvider = {
    id: "gateway",
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => input },
    generate: () => {
      if (!wait) return Promise.resolve(answer);
      wait = false;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  const provider = createSpendBudgetedModelProvider(
    physical,
    createSpendBudgetLedger({
      policy: {
        reserveOutputTokens: 10,
        priceTable: { gateway: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } },
        ...policy,
      },
    }),
  );
  const ask = () => provider.generate({ ...request });
  return {
    ask,
    slow: () => {
      wait = true;
      return ask();
    },
    finish: () => release?.(answer),
  };
}
const words = (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => "answered",
    (error: Error) => error.message,
  );

describe("what a person reads when a limit stops the work", () => {
  it("names the cost limit, what is used and what is left", async () => {
    const { ask } = chat({ maxRunUsd: 4 }, 1_500_000, 1_266_667);
    await ask();
    await ask();
    expect(await words(ask())).toBe(
      "Cost limit reached ($2.53 of $4.00 used). The next call to gateway could cost more than the $1.47 that is left. Raise the budget (maxRunUsd) to go on.",
    );
  });

  it("names the token limit in the same way", async () => {
    const { ask } = chat({ maxRunTokens: 20_000 }, 12_000, 9_450);
    await ask();
    expect(await words(ask())).toBe(
      "Token limit reached (9,450 of 20,000 used). The next call to gateway could use more than the 10,550 tokens that are left. Raise the budget (maxRunTokens) to go on.",
    );
  });

  it("says that a limit is too low for one call when nothing is used yet", async () => {
    expect(await words(chat({ maxRunUsd: 0.003 }, 5_000, 1).ask())).toBe(
      "Cost limit too low ($0.003). The next call to gateway could cost more than that. Raise the budget (maxRunUsd) to go on.",
    );
    expect(await words(chat({ maxRunTokens: 1_200 }, 5_000, 1).ask())).toBe(
      "Token limit too low (1,200). The next call to gateway could use more than that. Raise the budget (maxRunTokens) to go on.",
    );
  });

  it("names what calls that are still running hold", async () => {
    const { ask, slow, finish } = chat({ maxRunUsd: 0.05 }, 30_000, 5_000);
    await ask();
    const running = slow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await words(ask())).toBe(
      "Cost limit reached ($0.005 of $0.05 used, $0.03 held for calls that are still running). The next call to gateway could cost more than the $0.015 that is left. Raise the budget (maxRunUsd) to go on.",
    );
    finish();
    await running;
  });

  it("names the option of the surface that set the limit, and a program's own field otherwise", async () => {
    const named = { [Symbol.for("omega.spend.limit-names")]: { usd: "--spend-max-usd" } };
    expect(await words(chat({ maxRunUsd: 0.003, ...named }, 5_000, 1).ask())).toMatch(
      /\. Raise the budget \(--spend-max-usd\) to go on\.$/,
    );
    expect(await words(chat({ maxRunTokens: 1_200, ...named }, 5_000, 1).ask())).toMatch(
      /\. Raise the budget \(maxRunTokens\) to go on\.$/,
    );
  });

  it("does not ask for a higher limit when it only warns", () => {
    expect(limitReached({ maxRunTokens: 9_000, mode: "warn" }, "tokens", 61_000)).toBe(
      "Token limit reached (61,000 of 9,000 used).",
    );
    expect(limitReached({ maxRunUsd: 0.003, mode: "warn" }, "usd", 0, 0, "gateway")).toBe(
      "Cost limit too low ($0.003). The next call to gateway could cost more than that.",
    );
  });

  it("names both numbers when a call used more than the limit", async () => {
    expect(await words(chat({ maxRunUsd: 0.05 }, 1_000, 61_000).ask())).toBe(
      "Cost limit reached ($0.061 of $0.05 used). Raise the budget (maxRunUsd) to go on.",
    );
    expect(await words(chat({ maxRunTokens: 9_000 }, 1_000, 61_000).ask())).toBe(
      "Token limit reached (61,000 of 9,000 used). Raise the budget (maxRunTokens) to go on.",
    );
  });
});
