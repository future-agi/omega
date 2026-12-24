import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { PidBudgetController } from "./pid-budget-controller.js";
import { createOmega } from "./framework.js";
import { withDefaultModelOutputAllowance } from "./spend-budget.js";
import type { ModelRequest } from "./types.js";

const request = {
  agent: { id: "a", name: "A", instructions: "", model: "m" },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
} as unknown as ModelRequest;
const defaulted = withDefaultModelOutputAllowance(request, 65_536);

/** A vendor that refuses an output limit above `max` with `refusal`, and what it was sent. */
function vendor(
  max: number,
  refusal: string,
  status = 400,
  field: "max_tokens" | "max_completion_tokens" = "max_tokens",
) {
  const sent: unknown[] = [];
  const fetchImpl = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push(body[field]);
    if (Number(body[field] ?? 0) > max)
      return new Response(JSON.stringify({ error: { message: refusal } }), { status });
    if (body.stream === true)
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
    );
  }) as unknown as typeof fetch;
  return {
    sent,
    provider: new ChatCompletionsCompatibleProvider({
      id: "v",
      baseUrl: "https://vendor.example/v1",
      apiKey: "k",
      model: "m",
      fetch: fetchImpl,
      ...(field === "max_tokens" ? {} : { outputTokenParameter: field }),
    }),
  };
}

describe("Omega's own output limit on a model that allows less", () => {
  it.each([
    [
      "OpenAI",
      16_384,
      "max_tokens is too large: 65536. This model supports at most 16384 completion tokens, whereas you provided 65536.",
      16_384,
    ],
    [
      "Alibaba",
      8_192,
      "<400> InternalError.Algo.InvalidParameter: Range of max_tokens should be [1, 8192]",
      8_192,
    ],
    [
      "a shared window",
      32_000,
      "max_tokens is too large: 65536. This model's maximum context length is 32768 tokens and your request has 500 input tokens",
      4_096,
    ],
    ["no number", 4_096, "max_tokens exceeds the limit of your plan", 4_096],
  ])(
    "sends the request again with the limit the vendor states (%s), and starts there afterwards",
    async (_name, max, refusal, limit) => {
      const { sent, provider } = vendor(max, refusal);
      expect((await provider.generate(defaulted)).content).toBe("ok");
      expect((await provider.generate(defaulted)).content).toBe("ok");
      expect(sent).toEqual([65_536, limit, limit]);
    },
  );

  it("does the same for a provider that takes the limit as max_completion_tokens", async () => {
    const refusal = "max_completion_tokens is too large: 65536. This model supports at most 16384.";
    const { sent, provider } = vendor(16_384, refusal, 400, "max_completion_tokens");
    expect((await provider.generate(defaulted)).content).toBe("ok");
    for await (const _ of provider.stream(defaulted));
    expect(sent).toEqual([65_536, 16_384, 16_384]);

    const own = vendor(16_384, refusal, 400, "max_completion_tokens");
    await expect(own.provider.generate({ ...request, maxOutputTokens: 65_536 })).rejects.toThrow(
      "at most 16384",
    );
    expect(own.sent).toEqual([65_536]);
  });

  it("does the same on a stream", async () => {
    const { sent, provider } = vendor(8_192, "Range of max_tokens should be [1, 8192]", 422);
    let text = "";
    for await (const event of provider.stream(defaulted))
      if (event.kind === "model.stream.delta") text += event.content;
    expect(text).toBe("ok");
    expect(sent).toEqual([65_536, 8_192]);
  });

  it("keeps a limit on the request itself, and any other refusal", async () => {
    const own = vendor(8_192, "Range of max_tokens should be [1, 8192]");
    await expect(own.provider.generate({ ...request, maxOutputTokens: 65_536 })).rejects.toThrow(
      "[1, 8192]",
    );
    expect(own.sent).toEqual([65_536]);
    const other = vendor(8_192, "Unknown field: foo");
    await expect(other.provider.generate(defaulted)).rejects.toThrow("Unknown field");
    expect(other.sent).toEqual([65_536]);
  });
});

describe.each(["auto", "off"] as const)(
  "a run with streaming %s on a model that allows 8,192 tokens",
  (streaming) => {
    function run() {
      const { sent, provider } = vendor(8_192, "Range of max_tokens should be [1, 8192]");
      const agent = {
        id: "a",
        name: "A",
        instructions: "",
        model: "v",
        sandbox: { mode: "none" },
      } as const;
      const app = createOmega({ agents: [agent], providers: [provider], streaming });
      /** What `omega chat` does: the output limit comes from the pacing controller, the caller's or Omega's own. */
      const paced = async (baseMaxOutputTokens?: number) =>
        await app.runtime.run(
          agent,
          { input: "hi" },
          {
            pidBudgetController: new PidBudgetController(
              baseMaxOutputTokens === undefined ? {} : { baseMaxOutputTokens },
            ),
          },
        );
      return { sent, app, paced };
    }

    it("lowers Omega's own limit", async () => {
      const { sent, paced } = run();
      expect((await paced()).messages.at(-1)?.content).toBe("ok");
      expect(sent).toEqual([65_536, 8_192]);
    });

    it("keeps the caller's modelSettings.maxOutputTokens, also after it lowered its own", async () => {
      const { sent, app, paced } = run();
      const own = { modelSettings: { maxOutputTokens: 32_000 } };
      await expect(app.run("a", "hi", own)).rejects.toThrow("[1, 8192]");
      await paced();
      await expect(app.run("a", "hi", own)).rejects.toThrow("[1, 8192]");
      expect(sent).toEqual([32_000, 65_536, 8_192, 32_000]);
    });

    it("keeps the caller's limit on the pacing controller (--max-output-tokens)", async () => {
      const { sent, paced } = run();
      await expect(paced(32_000)).rejects.toThrow("[1, 8192]");
      expect(sent).toEqual([32_000]);
    });
  },
);
