// On OpenAI's Responses API the image travels inside the function_call_output. A route whose
// transport cannot carry tool-result images never offers a tool annotated resultMedia: ["image"].
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, PNG, viewChart } from "./tool-media.ts";

test("openai: the image reaches the model inside the tool result", async (t) => {
  t.mock.method(console, "log", () => {});
  const call = { id: "call_01", name: "view_chart", arguments: {} };
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.openai, { id: "01", toolCalls: [call] }, { tools: ["view_chart"] }),
      replyExchange(MODELS.openai, { id: "02", text: "Yes, up 12%." })
    ]
  }, () => main());
  assert.equal(result.content, "Yes, up 12%.");
  assert.deepEqual(result.toolResults[0]!.content, { shown: true });
  assert.equal(result.toolResults[0]!.media?.length, 1);
  const output = (requests[1]!.body.input as { type?: string; output?: unknown }[]).find((item) => item.type === "function_call_output")!.output;
  assert.deepEqual(output, [
    { type: "input_text", text: '{"shown":true}' },
    { type: "input_image", image_url: `data:image/png;base64,${PNG}`, detail: "auto" }
  ]);
});

test("groq (Chat Completions, no image bridge): the annotated tool is not offered", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: [replyExchange(MODELS.groq, { text: "I cannot see the chart." }, { tools: [] })] }, () => main(MODELS.groq));
  assert.equal("tools" in requests[0]!.body, false);
});

test("google (Chat Completions with the image bridge): the image follows the tool result in a user message", async (t) => {
  t.mock.method(console, "log", () => {});
  const call = { id: "call_01", name: "view_chart", arguments: {} };
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.google, { id: "01", toolCalls: [call] }, { tools: ["view_chart"] }),
      replyExchange(MODELS.google, { id: "02", text: "Yes, up 12%." })
    ]
  }, () => main(MODELS.google));
  assert.equal(result.toolResults[0]!.media?.length, 1);
  const messages = requests[1]!.body.messages as { role: string; content: unknown }[];
  const toolAt = messages.findIndex((message) => message.role === "tool");
  assert.ok(toolAt >= 0, "the tool result is sent");
  const after = messages.slice(toolAt + 1).find((message) => message.role === "user");
  assert.match(JSON.stringify(after?.content), new RegExp(`data:image/png;base64,${PNG.slice(0, 16)}`), "the image rides in the user message after the tool result");
});

test("an unannotated tool is offered, but its image is refused and the model gets text", async (t) => {
  const plain = tool({
    name: "view_chart",
    description: "Show today's sales chart.",
    execute: (_input, context) => ({ shown: context.emitMedia?.([{ type: "image", mimeType: "image/png", data: PNG }])?.accepted === true })
  });
  const call = { id: "call_01", name: "view_chart", arguments: {} };
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.groq, { id: "01", toolCalls: [call] }, { tools: ["view_chart"] }),
      replyExchange(MODELS.groq, { id: "02", text: "No chart came back." })
    ]
  }, () => runAgent({ name: "Analyst", instructions: "Look at the chart.", model: MODELS.groq, tools: [plain] }, "Sales?"));
  assert.deepEqual(result.toolResults[0]!.content, { shown: false });
  assert.equal(result.toolResults[0]!.metadata?.mediaAdmissionOmissionReason, "provider_unsupported");
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.output), ['{"shown":false}']);
  assert.ok(viewChart.annotations?.resultMedia);
});

test("an annotated tool that delivers no image fails, and the model sees the failure", async () => {
  const empty = tool({
    name: "view_chart",
    description: "Show today's sales chart.",
    annotations: { resultMedia: ["image"] },
    execute: () => ({ shown: false })
  });
  const call = { id: "call_01", name: "view_chart", arguments: {} };
  const { result } = await withReplay({
    exchanges: [
      replyExchange(MODELS.openai, { id: "01", toolCalls: [call] }),
      replyExchange(MODELS.openai, { id: "02", text: "The chart did not load." })
    ]
  }, () => runAgent({ name: "Analyst", instructions: "Look at the chart.", model: MODELS.openai, tools: [empty] }, "Sales?"));
  assert.equal(result.toolResults[0]!.ok, false);
  assert.equal(result.toolResults[0]!.error, "Tool required result media was not delivered: image.");
});
