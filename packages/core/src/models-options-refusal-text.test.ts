import { describe, expect, it } from "vitest";
import { ProviderRegistry, StructuredResponsesProvider } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { AgentSpec, ModelRequest, ModelStreamEvent } from "./types.js";

// Synthetic Responses wire fixtures: no network or credentials. The answer must contain only
// provider-authored text, even when the runtime withholds decline.explanation from stream viewers.
const refusal = "I cannot help with that request.";
const decline = { kind: "classifier_refusal", providerReason: "refusal", explanation: refusal };
const agent: AgentSpec = {
  id: "refusal-fixture",
  name: "Refusal fixture",
  model: "responses-refusal-fixture",
  instructions: "Answer the request.",
  tools: [],
  sandbox: { mode: "none" }
};
const request: ModelRequest = {
  agent,
  messages: [{ role: "user", content: "fixture request" }],
  tools: [],
  modalities: ["text"]
};
const message = (text = refusal, id = "message-one") => ({
  id,
  type: "message",
  role: "assistant",
  content: [{ type: "refusal", refusal: text }]
});
const completed = (output: unknown[] = []) => ({
  type: "response.completed",
  response: { id: "response-one", status: "completed", output }
});
const location = { item_id: "message-one", output_index: 0, content_index: 0 };

function fixture(reply: () => Response) {
  let calls = 0;
  const provider = new StructuredResponsesProvider({
    id: agent.model,
    model: "responses-fixture",
    baseUrl: "https://responses.example.test/v1",
    fetch: async () => {
      calls++;
      return reply();
    }
  });
  return { provider, calls: () => calls };
}

function streamFixture(events: readonly unknown[]) {
  return fixture(() => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  }));
}

async function collect(events: readonly unknown[]) {
  const wire = streamFixture(events);
  const observed: ModelStreamEvent[] = [];
  for await (const event of wire.provider.stream(request)) observed.push(event);
  expect(wire.calls()).toBe(1);
  return {
    observed,
    text: observed.filter((event) => event.kind === "model.stream.delta").map((event) => event.content).join(""),
    response: observed.find((event) => event.kind === "model.stream.completed")?.response
  };
}

const deltaEvents = [
  { type: "response.refusal.delta", ...location, delta: "I cannot help " },
  { type: "response.refusal.delta", ...location, delta: "with that request." }
];
const streamCases = [
  {
    name: "item done without deltas or item identifiers",
    events: [
      { type: "response.output_item.done", item: { type: "message", role: "assistant", content: message().content } },
      completed()
    ]
  },
  {
    name: "refusal deltas without snapshots",
    events: [...deltaEvents, completed()]
  },
  {
    name: "refusal done without deltas",
    events: [{ type: "response.refusal.done", ...location, refusal }, completed()]
  },
  {
    name: "content part done without deltas",
    events: [{ type: "response.content_part.done", ...location, part: message().content[0] }, completed()]
  },
  {
    name: "full lifecycle emits the refusal once",
    events: [
      { type: "response.output_item.added", output_index: 0, item: { ...message(), content: [] } },
      { type: "response.content_part.added", ...location, part: { type: "refusal", refusal: "" } },
      ...deltaEvents,
      { type: "response.refusal.done", ...location, refusal },
      { type: "response.content_part.done", ...location, part: message().content[0] },
      { type: "response.output_item.done", output_index: 0, item: message() },
      completed([message()])
    ]
  },
  {
    name: "snapshot supplies the suffix missing from deltas",
    events: [
      deltaEvents[0],
      { type: "response.refusal.done", ...location, refusal },
      { type: "response.output_item.done", output_index: 0, item: message() },
      completed([message()])
    ]
  },
  {
    name: "nonempty item added and repeated item done",
    events: [
      { type: "response.output_item.added", output_index: 0, item: message() },
      { type: "response.output_item.done", output_index: 0, item: message() },
      { type: "response.output_item.done", output_index: 0, item: message() },
      completed([message()])
    ]
  },
  {
    name: "terminal snapshot without earlier refusal events",
    events: [completed([message()])]
  },
  {
    name: "index-only deltas correlate with an identified item snapshot",
    events: [
      { type: "response.refusal.delta", output_index: 0, content_index: 0, delta: refusal },
      { type: "response.output_item.done", output_index: 0, item: message() },
      completed([message()])
    ]
  }
];

describe("Responses refusal text is answer content", () => {
  it.each([false, true])("generate preserves refusal text (empty convenience field=%s)", async (withConvenience) => {
    const wire = fixture(() => Response.json({
      id: "response-one",
      status: "completed",
      output: [message()],
      ...(withConvenience ? { output_text: "" } : {})
    }));
    const response = await wire.provider.generate(request);
    expect(response.content).toBe(refusal);
    expect(response.decline).toEqual(decline);
    expect(wire.calls()).toBe(1);
  });

  it("generate preserves mixed part ordering without duplicating convenience text", async () => {
    const wire = fixture(() => Response.json({
      status: "completed",
      output_text: "Before. After.",
      output: [{
        ...message(),
        content: [
          { type: "output_text", text: "Before. " },
          { type: "refusal", refusal },
          { type: "output_text", text: "After." }
        ]
      }]
    }));
    const response = await wire.provider.generate(request);
    expect(response.content).toBe(`Before. ${refusal}After.`);
    expect(response.decline).toEqual(decline);
  });

  it.each(streamCases)("stream: $name", async ({ events }) => {
    const result = await collect(events);
    expect(result.text).toBe(refusal);
    expect(result.response?.content).toBe(refusal);
    expect(result.response?.decline).toEqual(decline);
  });

  it("stream deduplicates by message and content index, not by text", async () => {
    const first = { ...message(), content: [...message().content, ...message().content] };
    const second = message(refusal, "message-two");
    const result = await collect([
      { type: "response.refusal.delta", ...location, delta: refusal },
      { type: "response.refusal.delta", ...location, content_index: 1, delta: refusal },
      { type: "response.output_item.done", output_index: 0, item: first },
      { type: "response.refusal.delta", item_id: "message-two", output_index: 1, content_index: 0, delta: refusal },
      { type: "response.output_item.done", output_index: 1, item: second },
      completed([first, second])
    ]);
    expect(result.text).toBe(refusal.repeat(3));
    expect(result.response?.content).toBe(refusal.repeat(3));
    expect(result.response?.decline).toEqual(decline);
  });

  it("stream emits refusal fragments before the final snapshot", async () => {
    const wire = streamFixture([...deltaEvents, { type: "response.refusal.done", ...location, refusal }, completed()]);
    const events = wire.provider.stream(request)[Symbol.asyncIterator]();
    try {
      expect((await events.next()).value).toMatchObject({
        kind: "model.stream.raw", raw: { type: "response.refusal.delta", delta: "I cannot help " }
      });
      expect((await events.next()).value).toMatchObject({
        kind: "model.stream.delta", content: "I cannot help ",
        metadata: { source: "response.refusal.delta", outputIndex: 0, contentIndex: 0 }
      });
    } finally {
      await events.return?.();
    }
  });

  it.each(["off", "auto"] as const)("runtime exposes the provider's refusal with streaming=%s", async (streaming) => {
    const wire = streaming === "off"
      ? fixture(() => Response.json({ status: "completed", output: [message()] }))
      : streamFixture([
          { type: "response.output_item.done", output_index: 0, item: message() },
          completed([message()])
        ]);
    const events: ModelStreamEvent[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(wire.provider),
      streaming,
      guardrailChecks: [{
        id: "refusal-output",
        stages: ["output"],
        check: ({ text }) => {
          expect(text).toBe(refusal);
          return { action: "pass" };
        }
      }]
    });
    const result = await runtime.run({
      ...agent, guardrails: [{ id: "refusal-output", description: "Check the answer.", severity: "block" }]
    }, { input: "fixture request" }, {
      onModelStreamEvent: (event) => { events.push(event); }
    });
    expect(result.content).toBe(refusal);
    expect(result.decline).toEqual(decline);
    expect(wire.calls()).toBe(1);
    expect(result.toolResults).toEqual([]);
    if (streaming === "off") {
      expect(events).toEqual([]);
    } else {
      // The held runtime stream intentionally removes diagnostic explanation, so content is essential.
      expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual([refusal]);
      expect(events.find((event) => event.kind === "model.stream.completed")?.response).toEqual({
        content: refusal,
        decline: { kind: "classifier_refusal", providerReason: "refusal" }
      });
    }
  });
});

describe("Responses refusal controls", () => {
  it("generate retains the convenience field for ordinary answers", async () => {
    const wire = fixture(() => Response.json({ status: "completed", output_text: "Convenience answer.", output: [] }));
    const response = await wire.provider.generate(request);
    expect(response.content).toBe("Convenience answer.");
    expect(response.decline).toBeUndefined();
  });

  it("generate does not classify ordinary text as a refusal", async () => {
    const wire = fixture(() => Response.json({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: refusal }] }]
    }));
    const response = await wire.provider.generate(request);
    expect(response.content).toBe(refusal);
    expect(response.decline).toBeUndefined();
  });

  it("stream preserves ordinary deltas without interpreting their prose", async () => {
    const result = await collect([
      { type: "response.output_text.delta", ...location, delta: refusal },
      { type: "response.output_item.done", output_index: 0,
        item: { ...message(), content: [{ type: "output_text", text: refusal }] } },
      completed()
    ]);
    expect(result.text).toBe(refusal);
    expect(result.response?.content).toBe(refusal);
    expect(result.response?.decline).toBeUndefined();
  });

  it("generate keeps withheld content empty instead of inventing refusal text", async () => {
    const wire = fixture(() => Response.json({
      status: "incomplete", incomplete_details: { reason: "content_filter" }, output: []
    }));
    const response = await wire.provider.generate(request);
    expect(response.content).toBe("");
    expect(response.decline).toEqual({ kind: "content_blocked", providerReason: "content_filter" });
  });

  it("generate does not invent words for an empty typed refusal", async () => {
    const wire = fixture(() => Response.json({ status: "completed", output: [message("")] }));
    const response = await wire.provider.generate(request);
    expect(response.content).toBe("");
    expect(response.decline).toEqual({ ...decline, explanation: "" });
  });

  it("stream does not invent words for an empty typed refusal", async () => {
    const result = await collect([
      { type: "response.output_item.done", output_index: 0, item: message("") }, completed()
    ]);
    expect(result.text).toBe("");
    expect(result.response?.content).toBe("");
    expect(result.response?.decline).toEqual({ ...decline, explanation: "" });
  });

  it("stream still rejects a provider-withheld terminal response", async () => {
    await expect(collect([
      { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" } } }
    ])).rejects.toThrow();
  });
});
