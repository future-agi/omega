// toolResultImageBridge puts the tool's image in a user message after the tool result, and keeps a
// placeholder in the tool message; imageDetailPolicy decides whether `detail` is sent at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatCompletionsModel } from "@omega/core";
import { vendorReply, withReplay } from "@omega/core/testing";
import { modelRequest } from "../../model-request.ts";
import { main, PIXEL } from "./media.ts";

const URL = "https://llm.internal.example/v1/chat/completions";
type Wire = { role: string; content: unknown }[];

test("the tool's image arrives in a user message after the tool result", async () => {
  const call = { id: "call_01", name: "take_screenshot", arguments: {} };
  const { result, requests } = await withReplay({
    exchanges: [
      { request: { url: URL, expect: { tools: ["take_screenshot"] } }, response: vendorReply("groq:openai/gpt-oss-120b", { toolCalls: [call] }) },
      { request: { url: URL }, response: vendorReply("groq:openai/gpt-oss-120b", { text: "Yes, it is green." }) }
    ]
  }, main);
  assert.equal(result.content, "Yes, it is green.");
  assert.deepEqual(result.toolResults[0]!.content, { captured: true });
  const messages = requests[1]!.body.messages as Wire;
  // Some servers refuse a user message right behind a tool result, so one that Omega does not know gets a short assistant message first.
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant", "tool", "assistant", "user"]);
  assert.match(String(messages[3]!.content), /\[image attached in following user message\]/);
  const bridged = messages[5]!.content as { type: string; image_url?: { url: string } }[];
  assert.deepEqual(bridged.map((part) => part.type), ["text", "image_url"]);
  assert.equal(bridged[1]!.image_url!.url, `data:image/png;base64,${PIXEL}`);
  // imageDetailPolicy "standard" keeps the input image's detail level.
  const input = messages[1]!.content as { type: string; image_url?: { detail?: string } }[];
  assert.equal(input[1]!.image_url!.detail, "high");
});

test("without the bridge the tool cannot deliver its image; detail is omitted without a policy", async () => {
  const exchange = { request: { url: URL }, response: vendorReply("groq:openai/gpt-oss-120b", { text: "ok" }) };
  const { requests } = await withReplay({ exchanges: [exchange, exchange, exchange] }, async () => {
    const plain = chatCompletionsModel({ id: "plain", baseUrl: "https://llm.internal.example/v1", model: "m" });
    assert.equal(plain.toolResultMedia, undefined);
    const image = { type: "image" as const, mimeType: "image/png", data: PIXEL, imageDetail: "original" as const };
    await plain.generate(modelRequest([image], { modalities: ["text", "image"] }));
    const standard = chatCompletionsModel({ id: "s", baseUrl: "https://llm.internal.example/v1", model: "m", imageDetailPolicy: "standard" });
    await standard.generate(modelRequest([image], { modalities: ["text", "image"] }));
    const original = chatCompletionsModel({ id: "o", baseUrl: "https://llm.internal.example/v1", model: "m", imageDetailPolicy: "original" });
    await original.generate(modelRequest([image], { modalities: ["text", "image"] }));
  });
  const detail = (n: number) => ((requests[n]!.body.messages as Wire)[1]!.content as { image_url: { detail?: string } }[])[0]!.image_url.detail;
  assert.deepEqual([detail(0), detail(1), detail(2)], [undefined, "auto", "original"]);
});
