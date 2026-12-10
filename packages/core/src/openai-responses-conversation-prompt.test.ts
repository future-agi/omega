import { describe, expect, it } from "vitest";
import { StructuredResponsesProvider, type AgentSpec, type ModelRequest } from "./index.js";

// OpenAI's Responses API takes `conversation` (a conversation id, or an object with the id) to read and extend a
// stored conversation, and `prompt` (`id`, optional `version`, optional `variables`) to use a reusable prompt template.
// https://platform.openai.com/docs/api-reference/responses/create

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const request = (extra: Record<string, unknown> = {}): ModelRequest =>
  ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"], ...extra } as never);

const completed = {
  id: "resp_1", object: "response", status: "completed", model: "m",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};

function build(extra: Record<string, unknown> = {}) {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "openai-responses:m", model: "m", baseUrl: "https://example.test/v1", apiKey: "k",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(completed);
    },
    ...extra
  } as never);
  return { provider, bodies };
}

describe("Responses conversation option", () => {
  it("sends a conversation id string as conversation", async () => {
    const { provider, bodies } = build({ conversation: "conv_123" });
    await provider.generate(request());
    expect(bodies[0]?.conversation).toBe("conv_123");
  });

  it("sends an { id } object as conversation", async () => {
    const { provider, bodies } = build({ conversation: { id: "conv_9" } });
    await provider.generate(request());
    expect(bodies[0]?.conversation).toEqual({ id: "conv_9" });
  });

  it("rejects a malformed conversation", () => {
    for (const conversation of ["", 3, {}, { id: "" }, { id: 4 }, null]) {
      expect(() => build({ conversation })).toThrow(TypeError);
    }
  });

  it("rejects conversation with store: false", () => {
    expect(() => build({ conversation: "conv_1", store: false })).toThrow(/store/);
  });

  it("refuses a call that also chains with previous_response_id", async () => {
    const { provider, bodies } = build({ conversation: "conv_1" });
    await expect(provider.generate(request({ responsesChain: { previousResponseId: "resp_0", newMessagesFrom: 1 } })))
      .rejects.toThrow(/conversation/);
    expect(bodies).toHaveLength(0);
  });
});

describe("Responses prompt option", () => {
  it("sends id, version and variables as prompt", async () => {
    const { provider, bodies } = build({ prompt: { id: "pmpt_1", version: "2", variables: { city: "Paris" } } });
    await provider.generate(request());
    expect(bodies[0]?.prompt).toEqual({ id: "pmpt_1", version: "2", variables: { city: "Paris" } });
  });

  it("sends only the id when version and variables are absent", async () => {
    const { provider, bodies } = build({ prompt: { id: "pmpt_1" } });
    await provider.generate(request());
    expect(bodies[0]?.prompt).toEqual({ id: "pmpt_1" });
  });

  it("rejects a malformed prompt", () => {
    for (const prompt of [null, "pmpt_1", {}, { id: "" }, { id: 1 }, { id: "p", version: 2 }, { id: "p", version: "" },
      { id: "p", variables: "x" }, { id: "p", variables: [] }, { id: "p", variables: { a: 1 } }, { id: "p", variables: null }]) {
      expect(() => build({ prompt })).toThrow(TypeError);
    }
  });
});

describe("Responses body without the options", () => {
  it("has neither field and equals the body of a provider given neither", async () => {
    const a = build();
    const b = build({ conversation: undefined, prompt: undefined });
    await a.provider.generate(request());
    await b.provider.generate(request());
    expect("conversation" in a.bodies[0]!).toBe(false);
    expect("prompt" in a.bodies[0]!).toBe(false);
    expect(JSON.stringify(b.bodies[0])).toBe(JSON.stringify(a.bodies[0]));
  });
});
