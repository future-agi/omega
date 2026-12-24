/** Newer Claude models on Bedrock take no forced tool, no sampling settings and no thinking budget. */
import { describe, expect, it } from "vitest";
import {
  agent,
  createBedrockProvider,
  createOmega,
  encodeAwsEventStreamMessage,
  InMemoryTraceSink,
} from "./index.js";
import type { BedrockProviderOptions } from "./index.js";
import type { JsonObject, ModelRequest, ModelResponse } from "./types.js";

const LOOK = {
  name: "look",
  description: "Looks",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  execute: () => ({ n: 7 }),
};
const NEW = "us.anthropic.claude-opus-5-6-v1:0",
  OLD = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const frame = (type: string, payload: object): Uint8Array =>
  encodeAwsEventStreamMessage({
    headers: { ":message-type": "event", ":event-type": type },
    payload: JSON.stringify(payload),
  });

/** Bedrock, answering with a call of `look` when `calls`, else with text. */
function bedrock(model: string, options: Partial<BedrockProviderOptions> = {}, calls = false) {
  const bodies: JsonObject[] = [];
  const fetch = (async (url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as JsonObject;
    bodies.push(body);
    const stopReason = calls ? "tool_use" : "end_turn",
      toolUse = { toolUseId: "t1", name: "look" };
    if (!String(url).endsWith("/converse-stream"))
      return Response.json({
        output: {
          message: {
            role: "assistant",
            content: [calls ? { toolUse: { ...toolUse, input: {} } } : { text: "ok" }],
          },
        },
        stopReason,
        usage,
      });
    const frames = [
      frame("messageStart", { role: "assistant" }),
      ...(calls ? [frame("contentBlockStart", { contentBlockIndex: 0, start: { toolUse } })] : []),
      frame("contentBlockDelta", {
        contentBlockIndex: 0,
        delta: calls ? { toolUse: { input: "{}" } } : { text: "ok" },
      }),
      frame("contentBlockStop", { contentBlockIndex: 0 }),
      frame("messageStop", { stopReason }),
      frame("metadata", { usage }),
    ];
    return new Response(new Blob(frames as unknown as BlobPart[]).stream(), {
      headers: { "content-type": "application/vnd.amazon.eventstream" },
    });
  }) as typeof globalThis.fetch;
  return {
    bodies,
    provider: createBedrockProvider({ model, region: "us-east-1", apiKey: "k", fetch, ...options }),
  };
}
const request = (extra: object = {}): ModelRequest =>
  ({
    agent: { name: "a", instructions: "", model: "m" },
    messages: [{ role: "user", content: "go" }],
    tools: [LOOK],
    modalities: ["text"],
    ...extra,
  }) as unknown as ModelRequest;
/** The answers of a whole and of a streamed call. */
async function both(
  { provider }: ReturnType<typeof bedrock>,
  sent: ModelRequest,
): Promise<ModelResponse[]> {
  const answers = [await provider.generate(sent)];
  for await (const event of provider.stream(sent))
    if (event.kind === "model.stream.completed") answers.push(event.response!);
  expect(answers).toHaveLength(2);
  return answers;
}
const NAMED = { type: "tool", name: "look" } as const;

describe("a newer Claude model on Bedrock", () => {
  it.each([["required"], [NAMED]])(
    "is offered a forced tool (%j), and a reply without a call says so",
    async (toolChoice) => {
      const api = bedrock(NEW);
      for (const answer of await both(api, request({ toolChoice })))
        expect(answer).toMatchObject({ content: "ok", metadata: { toolChoiceNotMet: toolChoice } });
      for (const body of api.bodies)
        expect((body.toolConfig as JsonObject).toolChoice).toEqual({ auto: {} });
      for (const answer of await both(bedrock(NEW, {}, true), request({ toolChoice })))
        expect(answer.metadata ?? {}).not.toHaveProperty("toolChoiceNotMet");
    },
  );

  it("is sent no sampling settings, and adaptive thinking in place of a budget", async () => {
    const fields = {
      top_k: 40,
      top_p: 0.5,
      thinking: { type: "enabled", budget_tokens: 2048 },
      anthropic_beta: ["x"],
    };
    const api = bedrock(NEW, { additionalModelRequestFields: fields, maxTokens: 4096 });
    await both(api, request({ temperature: 0.2, toolChoice: "required" }));
    for (const body of api.bodies) {
      expect(body.inferenceConfig).toEqual({ maxTokens: 4096 });
      expect(body.additionalModelRequestFields).toEqual({
        thinking: { type: "adaptive" },
        anthropic_beta: ["x"],
      });
    }
    const bare = bedrock(NEW);
    await both(bare, request({ temperature: 0 }));
    for (const body of bare.bodies) expect(body).not.toHaveProperty("inferenceConfig");
  });

  it("the trace names what was left out", async () => {
    const trace = new InMemoryTraceSink();
    const { provider } = bedrock(NEW, { additionalModelRequestFields: { top_k: 40 } });
    const spec = agent({
      id: "a",
      name: "A",
      instructions: "Answer.",
      model: provider.id,
      temperature: 0.2,
    });
    const omega = createOmega({ streaming: "off", trace, providers: [provider], agents: [spec] });
    await omega.runtime.run(omega.getAgent("a"), { input: "go" });
    expect(
      trace.events.find((event) => event.kind === "model.requested")!.data.appliedDefaults,
    ).toEqual({ provider: "bedrock", notSent: ["temperature", "topK"] });
  });
});

it.each([[OLD], ["amazon.nova-pro-v1:0"]])("%s is sent the settings as they are", async (model) => {
  const api = bedrock(model, { additionalModelRequestFields: { top_k: 40 } });
  for (const answer of await both(api, request({ temperature: 0.2, toolChoice: "required" })))
    expect(answer.metadata ?? {}).not.toHaveProperty("toolChoiceNotMet");
  for (const body of api.bodies) {
    expect(body.inferenceConfig).toEqual({ temperature: 0.2 });
    expect((body.toolConfig as JsonObject).toolChoice).toEqual({ any: {} });
    expect(body.additionalModelRequestFields).toEqual({ top_k: 40 });
  }
});

describe("thinking turned off for Claude on Bedrock", () => {
  const off = { thinking: { type: "disabled" }, anthropic_beta: ["x"] };

  it.each([
    [NEW],
    ["us.anthropic.claude-opus-5-5"],
    ["anthropic.claude-sonnet-5-6"],
    ["global.anthropic.claude-sonnet-5-5"],
    ["anthropic.claude-fable-5"],
    ["us.anthropic.claude-fable-5-2"],
    ["anthropic.claude-mythos-5-1"],
  ])("%s always thinks: it is left out", async (model) => {
    const api = bedrock(model, { additionalModelRequestFields: off });
    await both(api, request());
    for (const body of api.bodies)
      expect(body.additionalModelRequestFields).toEqual({ anthropic_beta: ["x"] });
    const alone = bedrock(model, {
      additionalModelRequestFields: { thinking: { type: "disabled" } },
    });
    await both(alone, request());
    for (const body of alone.bodies)
      expect(body).not.toHaveProperty("additionalModelRequestFields");
  });

  it.each([
    [OLD],
    ["us.anthropic.claude-opus-4-8"],
    ["us.anthropic.claude-opus-5"],
    ["anthropic.claude-sonnet-5"],
    ["anthropic.claude-haiku-5-5"],
  ])("%s is sent it as it is", async (model) => {
    const api = bedrock(model, { additionalModelRequestFields: off });
    await both(api, request());
    for (const body of api.bodies) expect(body.additionalModelRequestFields).toEqual(off);
  });

  it("the trace names it, and a request without it has no such field", async () => {
    const run = async (additionalModelRequestFields?: JsonObject): Promise<unknown> => {
      const trace = new InMemoryTraceSink();
      const { provider, bodies } = bedrock(
        NEW,
        additionalModelRequestFields === undefined ? {} : { additionalModelRequestFields },
      );
      const omega = createOmega({
        streaming: "off",
        trace,
        providers: [provider],
        agents: [agent({ id: "a", name: "A", instructions: "Answer.", model: provider.id })],
      });
      await omega.runtime.run(omega.getAgent("a"), { input: "go" });
      for (const body of bodies) expect(body).not.toHaveProperty("additionalModelRequestFields");
      return trace.events.find((event) => event.kind === "model.requested")!.data.appliedDefaults;
    };
    expect(await run({ thinking: { type: "disabled" } })).toEqual({
      provider: "bedrock",
      notSent: ["thinkingDisabled"],
    });
    expect(await run()).toBeUndefined();
  });
});
