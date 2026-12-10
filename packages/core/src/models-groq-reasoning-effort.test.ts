import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";
import type { ModelRequest } from "./types.js";

/**
 * `reasoningEffort: ""` is a caller saying "do not think on this request" (every deliverable generator sends
 * it). On Groq the field was then left out, and Groq's gpt-oss models think at their default, medium: the
 * reasoning ate the reply's output budget and a deliverable's JSON was cut off. Groq's gpt-oss models accept
 * only `low`, `medium` or `high` (`none` is refused: "`reasoning_effort` must be one of `low`, `medium`, or
 * `high`"), and its Qwen models accept `none` (all measured 2026-10-13). So "" goes out as the least the model
 * accepts: `low` on gpt-oss, `none` on Qwen. A request that names an effort, or none at all, is sent as before.
 */
function capture(spec: string) {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = createProviderFromModel(spec, {
    env: { GROQ_API_KEY: "k", OPENAI_API_KEY: "k", OMEGA_MODEL_RETRY: "off" },
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    }) as typeof fetch
  });
  return { provider, bodies };
}
const request = (reasoningEffort?: string): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "x", model: "m" },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  ...(reasoningEffort !== undefined ? { reasoningEffort } : {})
} as ModelRequest);

describe("Groq: an empty reasoning effort goes out as the least the model accepts", () => {
  it.each([
    ["groq:openai/gpt-oss-20b", "low"],
    ["groq:openai/gpt-oss-120b", "low"],
    ["groq:qwen/qwen3.8-27b", "none"]
  ])("%s: reasoningEffort \"\" is sent as reasoning_effort %s", async (spec, sent) => {
    const { provider, bodies } = capture(spec);
    await provider.generate(request(""));
    expect(bodies[0]!["reasoning_effort"]).toBe(sent);
  });

  it("an effort the caller names is sent as it is, and no effort sends no field", async () => {
    const { provider, bodies } = capture("groq:openai/gpt-oss-20b");
    await provider.generate(request("high"));
    await provider.generate(request());
    expect(bodies[0]!["reasoning_effort"]).toBe("high");
    expect(bodies[1]).not.toHaveProperty("reasoning_effort");
  });

  it("a Groq model with no reasoning control, and any other vendor, still sends no field for \"\"", async () => {
    for (const spec of ["groq:llama-3.3-70b-versatile", "openai:gpt-4o-mini"]) {
      const { provider, bodies } = capture(spec);
      await provider.generate(request(""));
      expect(bodies[0]).not.toHaveProperty("reasoning_effort");
    }
  });

  it("the streamed request carries the same field", async () => {
    const { provider, bodies } = capture("groq:openai/gpt-oss-20b");
    try {
      for await (const _ of provider.stream!(request(""))) void _;
    } catch {
      // The stand-in answers with JSON, not an event stream; only the request body is under test.
    }
    expect(bodies[0]!["reasoning_effort"]).toBe("low");
    expect(bodies[0]!["stream"]).toBe(true);
  });
});
