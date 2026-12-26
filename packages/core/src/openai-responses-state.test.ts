import { describe, expect, it } from "vitest";
import {
  defaultCacheSystemInInput,
  defaultPromptCacheRetention,
} from "./openai-responses-state.js";

const OPENAI = "https://api.openai.com/v1";

describe("the defaults only OpenAI's own API gets", () => {
  it("reads OpenAI's base URL with or without slashes at its end", () => {
    for (const url of [OPENAI, `${OPENAI}/`, `${OPENAI}///`]) {
      expect(
        defaultPromptCacheRetention(url, "gpt-5.1", { billingSource: "caller", env: {} }),
        url,
      ).toBe("24h");
      expect(defaultPromptCacheRetention(url, "gpt-5.1", { env: {} }), url).toBe("in_memory");
      expect(
        defaultPromptCacheRetention(url, "gpt-4o", { billingSource: "caller", env: {} }),
        url,
      ).toBeUndefined();
      expect(defaultCacheSystemInInput(url, "gpt-6.2"), url).toBe(true);
      expect(defaultCacheSystemInInput(url, "gpt-6.1"), url).toBe(false);
    }
  });

  it("takes no other base URL for OpenAI's", () => {
    for (const url of [
      `${OPENAI}x`,
      `${OPENAI}/x`,
      `${OPENAI}//x/`,
      `${OPENAI}/responses`,
      `${OPENAI} `,
      `/${OPENAI}`,
      "https://api.openai.com",
      "https://api.openai.com/",
      "https://api.openai.com/v",
      "http://api.openai.com/v1",
      "https://API.openai.com/v1",
      "https://proxy.example/v1",
      "",
    ]) {
      expect(
        defaultPromptCacheRetention(url, "gpt-5.1", { billingSource: "caller", env: {} }),
        url,
      ).toBeUndefined();
      expect(defaultCacheSystemInInput(url, "gpt-6.2"), url).toBe(false);
    }
  });

  it("reads a long run of slashes inside a base URL in time linear in its length", () => {
    const url = `${OPENAI}${"/".repeat(120_000)}x`;
    const started = performance.now();
    expect(
      defaultPromptCacheRetention(url, "gpt-5.1", { billingSource: "caller", env: {} }),
    ).toBeUndefined();
    expect(defaultCacheSystemInInput(url, "gpt-6.2")).toBe(false);
    expect(
      defaultPromptCacheRetention(`${OPENAI}${"/".repeat(120_000)}`, "gpt-5.1", { env: {} }),
    ).toBe("in_memory");
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
