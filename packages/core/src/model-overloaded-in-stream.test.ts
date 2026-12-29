// A server that has no room can say so inside a Responses stream, behind two frames that open the answer and hold nothing.
// That is a refusal as a 503 is: the call is sent again, and nobody is told of a failure that is mended.
import { describe, expect, it } from "vitest";
import { responsesFailedError, responsesStreamError } from "./model-stream-integrity.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { createProviderFromModel } from "./models.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const frame = (value: Record<string, unknown>): string =>
  `event: ${String(value.type)}\ndata: ${JSON.stringify(value)}\n\n`;
const opening =
  frame({
    type: "response.created",
    response: { id: "r1", status: "in_progress", output: [], usage: null },
  }) +
  frame({
    type: "response.in_progress",
    response: { id: "r1", status: "in_progress", output: [], usage: null },
  });
const words = "Our servers are currently overloaded. Please try again later.";
const errorEvent = (code: string): string =>
  frame({ type: "error", error: { type: "service_unavailable_error", code, message: words } });
const failedEvent = (code: string, extra: Record<string, unknown> = {}): string =>
  frame({
    type: "response.failed",
    response: {
      id: "r1",
      status: "failed",
      output: [],
      usage: null,
      error: { code, message: words },
      ...extra,
    },
  });
const healthy =
  opening +
  frame({ type: "response.output_text.delta", delta: "Full answer." }) +
  frame({
    type: "response.completed",
    response: {
      id: "r2",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Full answer." }],
        },
      ],
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    },
  });

const request: ModelRequest = {
  agent: { id: "a", name: "a", model: "m", instructions: "Answer." },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
};

function route(
  answers: readonly string[],
  retry: Record<string, unknown> = {},
): { provider: ModelProvider; sent: () => number } {
  let sent = 0;
  const fetch = (async () =>
    new Response(answers[Math.min(sent++, answers.length - 1)], {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as typeof globalThis.fetch;
  const provider = createProviderFromModel("openai:gpt-5.2", {
    apiKey: "k",
    env: {},
    fetch,
    api: "responses",
    retry: { sleep: async () => {}, ...retry },
  } as never);
  return { provider, sent: () => sent };
}

async function read(
  provider: ModelProvider,
): Promise<{ events: ModelStreamEvent[]; error: unknown }> {
  const events: ModelStreamEvent[] = [];
  try {
    for await (const event of provider.stream!(request)) events.push(event);
    return { events, error: undefined };
  } catch (error) {
    return { events, error };
  }
}
const kinds = (events: readonly ModelStreamEvent[], kind: string): number =>
  events.filter((event) => event.kind === kind).length;
const text = (events: readonly ModelStreamEvent[]): string =>
  events
    .map((event) =>
      event.kind === "model.stream.delta" && typeof event.content === "string" ? event.content : "",
    )
    .join("");

describe("an overload told inside a Responses stream", () => {
  for (const code of ["server_is_overloaded", "no_capacity", "slow_down", "rate_limit_exceeded"]) {
    for (const [name, failure] of [
      ["error", errorEvent(code)],
      ["response.failed", failedEvent(code)],
    ] as const) {
      for (const grant of [false, true]) {
        it(`${name} ${code}, gateway-status grant ${grant ? "on" : "off"}: is sent again, and the healthy reply is the answer`, async () => {
          const { provider, sent } = route([opening + failure, healthy], {
            resendGatewayErrorStatus: grant,
          });
          const { events, error } = await read(provider);
          expect(error).toBeUndefined();
          expect(sent()).toBe(2);
          expect(text(events)).toBe("Full answer.");
          expect(kinds(events, "model.stream.failed")).toBe(0);
        });
      }
    }
  }

  it("tells of the failure once, with its code, when the retries are spent", async () => {
    const { provider, sent } = route([opening + failedEvent("server_is_overloaded")], {
      maxRetries: 2,
    });
    const { events, error } = await read(provider);
    expect(sent()).toBe(3);
    expect(error).toMatchObject({
      status: 503,
      message: words,
      providerCode: "server_is_overloaded",
    });
    expect(kinds(events, "model.stream.failed")).toBe(1);
    expect(events.at(-1)).toMatchObject({
      kind: "model.stream.failed",
      error: words,
      metadata: { source: "response.failed", code: "server_is_overloaded" },
    });
  });

  const item = frame({
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "reasoning", id: "rs1", summary: [] },
  });
  it.each([
    [
      "words came first",
      opening +
        frame({ type: "response.output_text.delta", delta: "Full" }) +
        errorEvent("server_is_overloaded"),
    ],
    ["the model had begun an item", opening + item + errorEvent("server_is_overloaded")],
    [
      "the failure reports usage",
      opening +
        failedEvent("server_is_overloaded", {
          usage: { input_tokens: 9, output_tokens: 1, total_tokens: 10 },
        }),
    ],
    ["the server itself failed (error)", opening + errorEvent("server_error")],
    ["the server itself failed (response.failed)", opening + failedEvent("server_error")],
    ["the code is not known", opening + failedEvent("something_else")],
    ["the quota is spent", opening + failedEvent("insufficient_quota")],
    ["the quota is spent (error)", opening + errorEvent("insufficient_quota")],
  ])("is sent once, and told, when %s", async (_name, answer) => {
    for (const grant of [false, true]) {
      const { provider, sent } = route([answer, healthy], {
        resendGatewayErrorStatus: grant,
        resendInternalServerErrorStatus: grant,
      });
      const { events, error } = await read(provider);
      expect(sent()).toBe(1);
      expect(error).toBeInstanceOf(Error);
      expect(kinds(events, "model.stream.failed")).toBe(1);
    }
  });

  it("keeps the code of a failure that has no status", () => {
    const failed = responsesFailedError(
      { type: "response.failed", response: { error: { code: "server_error", message: words } } },
      words,
    );
    expect(failed).toMatchObject({ message: words, providerCode: "server_error" });
    expect(failed).not.toHaveProperty("status");
    expect(responsesStreamError({ type: "error", code: "server_is_overloaded" }).status).toBe(503);
  });

  it("passes a failure event on in its place when the stream goes on after it, or ends without an error", async () => {
    const provider: ModelProvider = {
      id: "p",
      supports: ["text"],
      async generate() {
        return { content: "" };
      },
      async *stream() {
        yield { kind: "model.stream.failed", error: "first" };
        yield { kind: "model.stream.delta", content: "x" };
        yield { kind: "model.stream.failed", error: "last" };
      },
    };
    const alone: ModelProvider = {
      ...provider,
      async *stream() {
        yield { kind: "model.stream.failed", error: "alone" };
      },
    };
    expect(
      (await read(createRetryingModelProvider(provider))).events.map(
        (event) => event.error ?? event.content,
      ),
    ).toEqual(["first", "x", "last"]);
    expect(
      (await read(createRetryingModelProvider(alone))).events.map((event) => event.error),
    ).toEqual(["alone"]);
  });
});
