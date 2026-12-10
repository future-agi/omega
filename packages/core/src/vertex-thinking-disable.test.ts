import { describe, expect, it } from "vitest";
import type { AgentSpec } from "./index.js";
import { createVertexGeminiProvider } from "./vertex-auth.js";

/**
 * `reasoningEffort: ""` documents itself as DISABLING thinking, and for months it did not: it only
 * omitted `reasoning_effort`, the model thought at its default budget INSIDE `max_tokens`, and the
 * shipped memory selector's 256-token cap left ~5 tokens for the visible answer — every selection
 * truncated after ~2 of the 10 requested ids, invisibly (finishReasons null, no error, every test
 * green; found by the pre-registered live smoke for $0.0074). No `reasoning_effort` VALUE closes the
 * gap on this endpoint — "none" is rejected with a 400, "minimal"/"low" still buy ~240 thinking
 * tokens (measured live 2026-08-11) — the only spelling honored is
 * `extra_body.google.thinking_config.thinking_budget: 0`. These tests pin the contract to the wire
 * bytes, where the defect lived.
 */

const agent: AgentSpec = {
  id: "agent_vertex_thinking",
  name: "Vertex Thinking Agent",
  instructions: "Answer.",
  model: "vertex",
  sandbox: { mode: "none" }
};

const sa = { client_email: "svc@proj.iam.gserviceaccount.com", private_key: "unused", token_uri: "https://oauth2.test/token" };

async function wireBody(
  reasoningEffort?: string,
  requestReasoningEffort?: string
): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> | undefined;
  const provider = createVertexGeminiProvider({
    serviceAccount: sa,
    project: "proj",
    location: "us-central1",
    model: "gemini-2.5-flash",
    tokenSource: async () => "tok",
    fetch: (async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body) as Record<string, unknown>;
      return Response.json({
        id: "chatcmpl_thinking",
        choices: [{ index: 0, message: { role: "assistant", content: "m1" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      });
    }) as unknown as typeof fetch,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {})
  });
  await provider.generate({
    agent,
    messages: [{ role: "user", content: "select" }],
    tools: [],
    modalities: ["text"],
    temperature: 0,
    maxOutputTokens: 256,
    ...(requestReasoningEffort !== undefined ? { reasoningEffort: requestReasoningEffort } : {})
  });
  if (body === undefined) throw new Error("provider sent no request");
  return body;
}

describe("createVertexGeminiProvider — reasoningEffort:\"\" must actually disable thinking", () => {
  it("sends thinking_budget 0 via extra_body and no reasoning_effort field", async () => {
    const body = await wireBody("");
    expect(body.extra_body).toEqual({ google: { thinking_config: { thinking_budget: 0 } } });
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it("keeps full default thinking untouched: reasoning_effort high, no extra_body", async () => {
    const body = await wireBody();
    expect(body.reasoning_effort).toBe("high");
    expect(body).not.toHaveProperty("extra_body");
  });

  it("passes an explicit effort level through verbatim, without a thinking override", async () => {
    const body = await wireBody("low");
    expect(body.reasoning_effort).toBe("low");
    expect(body).not.toHaveProperty("extra_body");
  });
});

/**
 * WB-EE5-001. The construction-time opt-out above was real; the PER-REQUEST one was not. An empty
 * `reasoningEffort` is falsy, so it only ever meant "omit `reasoning_effort`" on the wire — and this
 * endpoint reads an omitted field as "think at the default budget", inside the same `max_tokens` the
 * answer has to fit in. A single request asking not to think therefore got a thinking request.
 *
 * Measured on a re-pinned managed stack: an automation-fired run's final-response turn spent 980 of
 * its 1,024 output tokens and returned no user-visible content at all, twice, and the runtime
 * correctly called that a failed run (`OmegaFinalResponseRequiredError("empty_response")`). These
 * tests pin the per-request contract to the wire bytes, where the defect lived — the same place the
 * construction-time tests above pin theirs.
 */
describe("createVertexGeminiProvider — a PER-REQUEST reasoningEffort:\"\" must disable thinking too", () => {
  it("sends thinking_budget 0 for one request even though the provider defaults to high", async () => {
    const body = await wireBody(undefined, "");
    expect(body.extra_body).toEqual({ google: { thinking_config: { thinking_budget: 0 } } });
    // The falsy empty string still suppresses the field; the extra_body is what does the real work.
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it("leaves every other request on the provider's own default thinking", async () => {
    const body = await wireBody(undefined, "low");
    expect(body.reasoning_effort).toBe("low");
    expect(body).not.toHaveProperty("extra_body");
  });

  it("does not disable thinking when the request says nothing about it", async () => {
    const body = await wireBody();
    expect(body.reasoning_effort).toBe("high");
    expect(body).not.toHaveProperty("extra_body");
  });
});
