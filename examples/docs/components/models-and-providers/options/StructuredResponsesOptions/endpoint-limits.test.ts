// What each declaration changes on the wire, or refuses before it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { structuredResponsesModel } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { vendorReply, withReplay } from "@omega/core/testing";
import { modelRequest } from "../../model-request.ts";
import { main } from "./endpoint-limits.ts";

const URL = "https://responses.internal.example/v1/responses";
const reply = (text: string) => ({ request: { url: URL }, response: vendorReply(MODELS.openai, { text }) });

test("requireStream: with streaming off, generate() still sends a streaming request", async () => {
  const { result, requests } = await withReplay({ exchanges: [reply("Lisbon.")] }, main);
  assert.equal(result.content, "Lisbon.");
  assert.equal(requests[0]!.body.stream, true);
});

test("the other declarations: fields dropped, a capped request refused, original detail sent as auto", async () => {
  const tool = { name: "get_weather", description: "Forecast.", inputSchema: { type: "object", properties: {} } };
  const image = { type: "image" as const, mimeType: "image/png", url: "https://example.com/a.png", imageDetail: "original" as const };
  const { requests } = await withReplay({ exchanges: [reply("a"), reply("b"), reply("c"), reply("d")] }, async () => {
    const make = (limited: boolean) => structuredResponsesModel({
      baseUrl: "https://responses.internal.example/v1",
      model: "qwen2.5-7b-instruct",
      ...(limited ? { supportsTemperature: false, honorsMaxOutputTokens: false, supportsToolChoiceNone: false, supportsOriginalImageDetail: false } : { supportsOriginalImageDetail: true })
    });
    const limited = make(true);
    assert.equal(limited.honorsMaxOutputTokens, false);
    await limited.generate(modelRequest([image], { temperature: 0.2, toolChoice: "none", tools: [tool], modalities: ["text", "image"] }));
    await assert.rejects(limited.generate(modelRequest("hi", { maxOutputTokens: 100 })), /does not support provider-side maxOutputTokens; capped request refused before dispatch/);
    const full = make(false);
    await full.generate(modelRequest([image], { temperature: 0.2, toolChoice: "none", tools: [tool], modalities: ["text", "image"] }));
    await full.generate(modelRequest("hi", { maxOutputTokens: 100 }));
    await full.generate(modelRequest("hi"));
  });
  const [limited, full, capped] = requests.map((r) => r.body);
  assert.equal("temperature" in limited!, false);
  assert.equal("tool_choice" in limited!, false);
  const detail = (body: Record<string, unknown>) => ((body.input as { content: { detail?: string }[] }[])[0]!.content[0]!.detail);
  assert.equal(detail(limited!), "auto");
  assert.equal(full!.temperature, 0.2);
  assert.equal(full!.tool_choice, "none");
  assert.equal(detail(full!), "original");
  assert.equal(capped!.max_output_tokens, 100);
});
