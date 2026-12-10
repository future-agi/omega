import { describe, expect, it } from "vitest";
import { createRetryingModelProvider } from "@omega/core";
import { isTransientChatError } from "./retry-policy.js";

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
