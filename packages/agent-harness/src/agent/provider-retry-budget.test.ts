import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "@omega/core";
import { resolveModelProvider } from "./provider.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const request = { agent: { id: "fixture", name: "Fixture", model: "openai:gpt-4o-mini", instructions: "Finish." },
  messages: [{ role: "user", content: "Finish." }], tools: [], modalities: ["text"] } as ModelRequest;

describe("harness provider retry budget defaults", () => {
  it.each([false, true])("uses one ten-minute retry budget and honors disable (off=%s)", async (off) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const fetch = vi.fn(async () => {
      if (fetch.mock.calls.length <= 56) return new Response(JSON.stringify({ error: { message: "Rate limited", type: "rate_limit_error" } }), {
        status: 429, headers: { "retry-after": "1", "content-type": "application/json" }
      });
      return new Response(JSON.stringify({ id: "fixture-response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Recovered." }] }] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    });
    const provider = resolveModelProvider("openai:gpt-4o-mini", {
      env: { OPENAI_API_KEY: "fixture-not-a-key", ...(off ? { OMEGA_MODEL_RETRY: "off" } : {}) }, fetch
    });
    const outcome = provider.generate(request).then((result) => ({ result }), (error: unknown) => ({ error }));
    await vi.runAllTimersAsync();
    const settled = await outcome;
    if (off) {
      expect(settled).toHaveProperty("error");
      expect(fetch).toHaveBeenCalledTimes(1);
    } else {
      if (!("result" in settled)) throw settled.error;
      expect(settled.result.content).toBe("Recovered.");
      expect(fetch).toHaveBeenCalledTimes(57);
    }
  });
});
