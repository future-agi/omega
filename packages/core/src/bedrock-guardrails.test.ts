import { describe, expect, it } from "vitest";
import { createBedrockConverseFake, type FakeEvent } from "../test/bedrock-converse-fake.js";
import { createBedrockProvider, type BedrockProviderOptions } from "./bedrock-provider.js";
import { collectModelStream } from "./streaming.js";
import type { ModelRequest } from "./types.js";

// Guardrails on Converse (https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-use-converse-api.html): the `guardrail` option sends
// `guardrailConfig`; a BLOCKED intervention declines as content_blocked, an ANONYMIZED one returns the masked text. Deterministic fixtures:
// the in-process Converse fake, no network.

const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const MODEL = "anthropic.claude-sonnet-4-5-20250929-v1:0";
const ENV = { AWS_ACCESS_KEY_ID: CREDENTIALS.accessKeyId, AWS_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey, AWS_REGION: "us-east-1" };
const noFiles = async () => undefined;
const GUARDRAIL = { id: "gr1a2b3c4d5e", version: "3" };
const SECRET_MATCH = "jane.doe@example.com";
const SECRET_OUTPUT = "model said: jane.doe@example.com is the address";

const request = (): ModelRequest => ({
  agent: { id: "a", name: "A", instructions: "", model: "bedrock:x" } as ModelRequest["agent"],
  messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"]
});
const make = (fake: { fetch: typeof fetch }, options: Partial<BedrockProviderOptions> = {}) =>
  createBedrockProvider({ model: MODEL, env: ENV, readFile: noFiles, fetch: fake.fetch, ...options });

const trace = (action: "BLOCKED" | "ANONYMIZED" | "NONE") => ({
  guardrail: {
    modelOutput: [SECRET_OUTPUT],
    outputAssessments: { [GUARDRAIL.id]: [{ sensitiveInformationPolicy: { piiEntities: [{ type: "EMAIL", match: SECRET_MATCH, action }] } }] }
  }
});
const reply = (text: string, stopReason: string, traceBody?: unknown) => ({
  json: {
    output: { message: { role: "assistant", content: [{ text }] } }, stopReason,
    usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, ...(traceBody !== undefined ? { trace: traceBody } : {})
  }
});
const streamed = (text: string, stopReason: string, traceBody?: unknown): FakeEvent[] => [
  { type: "messageStart", event: { role: "assistant" } },
  { type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { text } } },
  { type: "contentBlockStop", event: { contentBlockIndex: 0 } },
  { type: "messageStop", event: { stopReason } },
  { type: "metadata", event: { usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, ...(traceBody !== undefined ? { trace: traceBody } : {}) } }
];
async function rejection(work: () => Promise<unknown>): Promise<Error> {
  try { await work(); } catch (error) { return error as Error; }
  throw new Error("expected a rejection");
}

describe("Bedrock guardrail option: request body", () => {
  it("sends no guardrailConfig when the option is unset", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply("ok", "end_turn")] });
    await make(fake).generate(request());
    expect(fake.requests[0]!.body).not.toHaveProperty("guardrailConfig");
  });

  it("sends guardrailConfig with trace disabled by default", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply("ok", "end_turn")] });
    await make(fake, { guardrail: GUARDRAIL }).generate(request());
    expect(fake.requests[0]!.body.guardrailConfig).toEqual({ guardrailIdentifier: GUARDRAIL.id, guardrailVersion: "3", trace: "disabled" });
  });

  it("sends the chosen trace, and streamProcessingMode on a stream only", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply("ok", "end_turn"), { events: streamed("ok", "end_turn") }] });
    const bedrock = make(fake, { guardrail: { ...GUARDRAIL, trace: "enabled_full", streamProcessingMode: "async" } });
    await bedrock.generate(request());
    await collectModelStream(bedrock.stream!(request()));
    expect(fake.requests[0]!.body.guardrailConfig).toEqual({ guardrailIdentifier: GUARDRAIL.id, guardrailVersion: "3", trace: "enabled_full" });
    expect(fake.requests[1]!.body.guardrailConfig).toEqual({ guardrailIdentifier: GUARDRAIL.id, guardrailVersion: "3", trace: "enabled_full", streamProcessingMode: "async" });
  });
});

describe("Bedrock guardrail option: validation", () => {
  const bad: [string, unknown][] = [
    ["a non-object", "gr1"], ["no id", { version: "1" }], ["an empty id", { id: "", version: "1" }], ["no version", { id: "gr1" }],
    ["a version that is not DRAFT or a number", { id: "gr1", version: "latest" }], ["an unknown trace", { id: "gr1", version: "1", trace: "verbose" }],
    ["an unknown stream mode", { id: "gr1", version: "1", streamProcessingMode: "fast" }], ["an unknown field", { id: "gr1", version: "1", extra: true }]
  ];
  for (const [name, guardrail] of bad) {
    it(`refuses ${name} with a TypeError that echoes no value`, () => {
      const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
      let thrown: unknown;
      try { make(fake, { guardrail } as never); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(TypeError);
      const message = (thrown as Error).message;
      for (const value of ["gr1", "latest", "verbose", "fast"]) expect(message).not.toContain(value);
    });
  }
  it("accepts DRAFT and a guardrail ARN", () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    expect(() => make(fake, { guardrail: { id: "arn:aws:bedrock:us-east-1:123456789012:guardrail/gr1a2b3c4d5e", version: "DRAFT" } })).not.toThrow();
  });
});

describe("Bedrock guardrail option: interventions", () => {
  for (const mode of ["generate", "stream"] as const) {
    const run = async (text: string, stopReason: string, traceBody?: unknown, trace: "enabled" | "disabled" = "enabled") => {
      const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [mode === "generate" ? reply(text, stopReason, traceBody) : { events: streamed(text, stopReason, traceBody) }] });
      const bedrock = make(fake, { guardrail: { ...GUARDRAIL, trace } });
      return mode === "generate" ? bedrock.generate(request()) : collectModelStream(bedrock.stream!(request()));
    };

    it(`${mode}: an ANONYMIZED intervention returns the masked text as the answer`, async () => {
      const response = await run("Write to {EMAIL}.", "guardrail_intervened", trace("ANONYMIZED"));
      expect(response.content).toBe("Write to {EMAIL}.");
      expect(response.decline).toBeUndefined();
    });

    it(`${mode}: a BLOCKED intervention declines as content_blocked`, async () => {
      const response = await run("Sorry, the model cannot answer this question.", "guardrail_intervened", trace("BLOCKED"));
      expect(response.decline).toEqual({ kind: "content_blocked", providerReason: "guardrail_intervened" });
    });

    it(`${mode}: BLOCKED wins when one assessment blocks and another anonymizes`, async () => {
      const mixed = { guardrail: { outputAssessments: { [GUARDRAIL.id]: [
        { sensitiveInformationPolicy: { piiEntities: [{ type: "EMAIL", match: SECRET_MATCH, action: "ANONYMIZED" }] } },
        { contentPolicy: { filters: [{ type: "HATE", confidence: "HIGH", action: "BLOCKED" }] } }
      ] } } };
      const response = await run("Sorry.", "guardrail_intervened", mixed);
      expect(response.decline?.kind).toBe("content_blocked");
    });

    it(`${mode}: an intervention with no trace to read stays content_blocked`, async () => {
      const response = await run("Sorry.", "guardrail_intervened", undefined, "disabled");
      expect(response.decline?.kind).toBe("content_blocked");
    });

    it(`${mode}: a response without an intervention is unchanged`, async () => {
      const response = await run("Fine.", "end_turn", trace("NONE"));
      expect(response.content).toBe("Fine.");
      expect(response.decline).toBeUndefined();
    });

    it(`${mode}: trace match text and model output stay out of the response and its raw record`, async () => {
      const response = await run("Write to {EMAIL}.", "guardrail_intervened", trace("ANONYMIZED"));
      const text = JSON.stringify(response);
      expect(text).not.toContain(SECRET_MATCH);
      expect(text).not.toContain("modelOutput");
    });
  }

  it("a stream's raw events carry no trace", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [{ events: streamed("Write to {EMAIL}.", "guardrail_intervened", trace("ANONYMIZED")) }] });
    const bedrock = make(fake, { guardrail: { ...GUARDRAIL, trace: "enabled" } });
    const seen: string[] = [];
    for await (const event of bedrock.stream!(request())) seen.push(JSON.stringify(event));
    expect(seen.join("\n")).not.toContain(SECRET_MATCH);
    expect(seen.join("\n")).not.toContain("modelOutput");
  });

  it("without the option an intervention is content_blocked as before, whatever the trace says", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply("Write to {EMAIL}.", "guardrail_intervened", trace("ANONYMIZED"))] });
    const response = await make(fake).generate(request());
    expect(response.decline).toEqual({ kind: "content_blocked", providerReason: "guardrail_intervened" });
  });

  it("an HTTP error names no trace content", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [{ json: { message: "The guardrail was not found." }, status: 400, errorType: "ValidationException" }] });
    const error = await rejection(() => make(fake, { guardrail: GUARDRAIL }).generate(request()));
    expect(error.message).not.toContain(SECRET_MATCH);
  });
});
