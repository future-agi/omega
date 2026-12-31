// What a model provider answers when it refuses, in the words of real providers: the card says the sentence in the answer, never
// its JSON, and names what to do when trying again cannot help. The error's form is core's (model-provider-http-error.ts).
import { describe, expect, it } from "vitest";
import { failureCause, failureDisplayText } from "./failure-cause.js";

const refused = (status: number, body: unknown, id = "own-gateway") =>
  `Model provider ${id} failed: ${status} ${typeof body === "string" ? body : JSON.stringify(body)}`;
const openai = (message: string, code: string) => ({
  error: { message, type: "invalid_request_error", param: null, code },
});
const anthropic = (type: string, message: string) => ({
  type: "error",
  error: { type, message },
  request_id: "req_1",
});
const read = (error: string, kind = "agent", model?: string) => {
  const cause = failureCause(error, kind, model);
  return { ...cause, text: failureDisplayText(error, cause) };
};

describe("a provider's refusal", () => {
  it.each([
    [
      "no-credit",
      refused(
        429,
        openai(
          "You exceeded your current quota, please check your plan and billing details.",
          "insufficient_quota",
        ),
      ),
      "You exceeded your current quota, please check your plan and billing details.",
      "The provider says that this account has no credit left.",
    ],
    [
      "no-credit",
      refused(
        400,
        anthropic(
          "invalid_request_error",
          "Your credit balance is too low to access the Anthropic API.",
        ),
        "anthropic",
      ),
      "Your credit balance is too low to access the Anthropic API.",
      "Anthropic says that this account has no credit left.",
    ],
    [
      "too-long",
      refused(
        400,
        anthropic("invalid_request_error", "prompt is too long: 214031 tokens > 200000 maximum"),
        "anthropic",
      ),
      "prompt is too long: 214031 tokens > 200000 maximum",
      "This step was given more text than the model takes.",
    ],
    [
      "too-long",
      refused(
        400,
        openai("This model's maximum context length is 128000 tokens.", "context_length_exceeded"),
      ),
      "This model's maximum context length is 128000 tokens.",
      "This step was given more text than the model takes.",
    ],
    [
      "unknown-model",
      refused(
        404,
        openai(
          "The model `gpt-9` does not exist or you do not have access to it.",
          "model_not_found",
        ),
        "openai",
      ),
      "The model `gpt-9` does not exist or you do not have access to it.",
      "OpenAI does not know this model, or this account may not use it.",
    ],
    [
      "unknown-model",
      refused(404, anthropic("not_found_error", "model: claude-none"), "anthropic"),
      "model: claude-none",
      "Anthropic does not know this model, or this account may not use it.",
    ],
    [
      "overloaded",
      refused(529, anthropic("overloaded_error", "Overloaded"), "anthropic"),
      "Overloaded",
      "Anthropic has too much to do at the moment.",
    ],
  ])("%s: %s", (kind, error, text, headline) => {
    const said = read(error);
    expect([said.kind, said.text, said.headline]).toEqual([kind, text, headline]);
    expect(said.next).toMatch(/\.$/);
  });

  it("says the sentence of any other answer, also of one that was cut or quotes, and the whole error when there is none", () => {
    const broken = "The server had an error while processing your request.";
    expect(read(refused(500, { error: { message: broken } }))).toMatchObject({
      kind: "step",
      headline: undefined,
      text: broken,
    });
    const quoting = 'Unknown field "tempo" in line 1\nof the body';
    expect(read(refused(400, { error: { message: quoting } })).text).toBe(quoting);
    expect(
      read(
        refused(
          400,
          JSON.stringify({ error: { message: broken, param: "x".repeat(50) } }).slice(0, 100),
        ),
      ).text,
    ).toBe(broken);
    const slow = "Rate limit reached for gpt-6.3. Please try again in 20s.";
    expect(read(refused(429, openai(slow, "rate_limit_exceeded")))).toMatchObject({
      kind: "rate-limit",
      waitSeconds: 20,
      text: slow,
    });
    for (const error of [refused(502, "<html>Bad gateway</html>"), refused(500, "{}")])
      expect(read(error).text).toBe(error);
  });

  it("takes a limit per minute that passes for a rate limit, though it speaks of a quota", () => {
    const message =
      "You exceeded your current quota, please check your plan and billing details. Please retry in 21.3s.";
    expect(
      read(refused(429, { error: { code: 429, message, status: "RESOURCE_EXHAUSTED" } }, "google"))
        .kind,
    ).toBe("rate-limit");
  });

  it("knows Omega's own sentence about a refused key, and keeps it: it names what to set", () => {
    const own =
      "Anthropic refused the key (401: invalid x-api-key). Set ANTHROPIC_API_KEY to a valid key and run again.";
    expect(read(own, "agent", "anthropic:claude-sonnet-5-6")).toMatchObject({
      kind: "credentials",
      credentials: "refused",
      text: own,
    });
  });

  it("reads none of this in a tool's words, nor in a step's own error", () => {
    const tool = refused(400, openai("The model `gpt-9` does not exist", "model_not_found"));
    expect(read(tool, "tool")).toMatchObject({ kind: "tool", text: tool });
    for (const own of [
      "The hall is overloaded",
      "Order 402: payment required",
      "prompt is too long for the sign",
    ])
      expect(read(own)).toMatchObject({ kind: "step", text: own });
  });
});
