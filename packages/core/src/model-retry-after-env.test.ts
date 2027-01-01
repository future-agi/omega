import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";

describe("OMEGA_MODEL_MAX_RETRY_AFTER_MS", () => {
  const call = async (env: Record<string, string>, own: { maxRetryAfterMs?: number } = {}) => {
    const waits: number[] = [];
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      return calls === 1
        ? new Response("busy", { status: 429, headers: { "retry-after": "120" } })
        : Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
    }) as typeof globalThis.fetch;
    const provider = createProviderFromModel("groq:m", {
      env: { GROQ_API_KEY: "k", ...env },
      fetch,
      retry: { jitter: "none", sleep: async (ms) => void waits.push(ms), ...own },
    });
    const answer = await provider
      .generate({
        agent: { id: "a", name: "a", instructions: "x", model: "groq:m" },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      } as never)
      .then(({ content }) => content)
      .catch(() => "refused");
    return { answer, waits };
  };

  it("lets a provider made from a model's name wait longer, unless its own option says otherwise", async () => {
    expect(await call({})).toEqual({ answer: "refused", waits: [] });
    const env = { OMEGA_MODEL_MAX_RETRY_AFTER_MS: "300000" };
    expect(await call(env)).toEqual({ answer: "ok", waits: [120_000] });
    expect(await call(env, { maxRetryAfterMs: 60_000 })).toEqual({ answer: "refused", waits: [] });
  });
});
