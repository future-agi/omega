// Text goes to the first route. An image skips the text-only echo route and reaches the vision
// route; with no route that takes images, the run is refused before anything is called.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatCompletionsModel, modelRouter, runAgent } from "@omega/core";
import { vendorReply, withReplay } from "@omega/core/testing";
import { main } from "./modalities.ts";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const IMAGE = [
  { type: "text" as const, text: "What is in this picture?" },
  { type: "image" as const, mimeType: "image/png", data: PIXEL }
];

test("a text request goes to the first route", async () => {
  const { result, requests } = await withReplay({ exchanges: [] }, () => main("Say hello."));
  assert.equal(result.content, "Echo: Say hello.");
  assert.equal(requests.length, 0);
});

test("an image request skips the text-only route", async () => {
  const exchange = {
    request: { url: "https://llm.internal.example/v1/chat/completions" },
    response: vendorReply("groq:openai/gpt-oss-120b", { text: "A single white pixel." })
  };
  const { result, requests } = await withReplay({ exchanges: [exchange] }, () => main(IMAGE));
  assert.equal(result.content, "A single white pixel.");
  const user = (requests[0]!.body.messages as { role: string; content: unknown }[]).find((m) => m.role === "user");
  assert.deepEqual((user!.content as { type: string }[]).map((part) => part.type), ["text", "image_url"]);
});

test("no route takes images: refused before any call", async () => {
  await assert.rejects(
    withReplay({ exchanges: [] }, () => {
      const router = modelRouter({
        id: "picker",
        providers: [{ provider: chatCompletionsModel({ id: "vision", model: "m", baseUrl: "https://llm.internal.example/v1" }), modalities: ["text"] }]
      });
      return runAgent({ name: "D", instructions: "Describe.", model: router.id }, IMAGE, { providers: [router] });
    }),
    // The router's modalities are its routes' modalities, so the runtime refuses the request first.
    { message: "Model provider picker does not support required modalities: image." }
  );
});
