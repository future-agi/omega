// Each group of createOmegaModelProviderAdapter's options, by its effect: the descriptor reaches the
// provider, the generate context and the conformance evidence; the passed-through declarations let a
// spend budget run the adapter (and each missing one refuses it); `supports`, `toolResultMedia` and
// `stream` decide what the adapter is sent and how it answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chatCompletionsModel,
  OmegaSpendBudgetExceededError,
  estimateSerializedInputTokensUpperBound,
  providerSupportsToolResultMedia,
  runAgent,
  type ModelProvider
} from "@omega/core";
import { createOmegaModelProviderAdapter } from "@omega/model-provider-adapter";
import { vendorReply, withReplay } from "@omega/core/testing";
import { answer } from "../../stand-in.ts";
import { main as declarations, logged } from "./declarations.ts";
import { acmeModel, main as descriptor, type CompletionClient } from "./descriptor.ts";
import { main as mediaAndStream, visionModel, type VisionClient } from "./media-and-stream.ts";

test("descriptor: the fields reach the provider, generate's context and the kit's evidence", async () => {
  const seen: string[] = [];
  const client: CompletionClient = {
    async complete({ model, prompt }) {
      seen.push(model);
      return { text: answer(prompt) };
    }
  };
  const { isAdapter, descriptor: described, kit } = await descriptor(client);
  assert.equal(isAdapter, true);
  assert.deepEqual(described, {
    id: "acme:assist-2",
    supports: ["text"],
    providerKind: "acme-complete",
    providerModel: "assist-2",
    credentialRef: "ACME_API_KEY",
    packageId: "@acme/omega-provider",
    adapterFamily: "acme",
    metadata: {
      region: "eu-west-1",
      concreteProviderPackage: "@acme/omega-provider",
      adapterFamily: "acme",
      credentialRef: "ACME_API_KEY"
    }
  });
  assert.deepEqual(seen, ["assist-2"], "generate read the model name from the descriptor");
  assert.equal(kit.ready, true);
  assert.equal(kit.report.providerKind, "acme-complete");
  assert.equal(kit.report.providerModel, "assist-2");
  assert.equal(kit.summary.package, "@acme/omega-provider");
  assert.equal(kit.summary.adapterFamily, "acme");
  assert.equal(kit.report.smoke.receipt.metadata?.credentialRef, "ACME_API_KEY");
  assert.equal(acmeModel(client).supports.join(), "text", "supports defaults to text");
});

test("declarations: the wrapped provider's declarations let a spend budget cap and price the adapter", async () => {
  const lines: string[] = [];
  const url = "https://llm.internal.example/v1/chat/completions";
  const { result, requests } = await withReplay(
    { exchanges: [{ request: { url, expect: { stream: false, body: { max_tokens: 1024 } } }, response: vendorReply("groq:qwen2.5-7b-instruct", { text: "Lisbon." }) }] },
    () => declarations((line) => lines.push(line))
  );
  assert.equal(result.content, "Lisbon.");
  assert.equal(requests[0]!.body.model, "qwen2.5-7b-instruct");
  assert.deepEqual(lines, ["gateway: 2 messages, cap 1024"]);
  assert.ok((result.usage?.costUsd ?? 0) > 0, "the call was priced with the table");
});

test("declarations: without each one, a spend budget refuses the adapter before generate runs", async () => {
  const base = {
    id: "rules",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => estimateSerializedInputTokensUpperBound({ n: 1 }, 64) },
    billing: "free" as const
  };
  for (const missing of ["honorsMaxOutputTokens", "hardBudget", "billing"] as const) {
    let called = 0;
    const { [missing]: _dropped, ...rest } = base;
    const model = createOmegaModelProviderAdapter({
      ...rest,
      async generate() {
        called += 1;
        return { content: "ok" };
      }
    });
    await assert.rejects(
      runAgent({ name: "Helper", instructions: "Answer.", model: model.id }, "hi", {
        providers: [model],
        spendBudget: { maxRunUsd: 1, maxRunTokens: 10_000 }
      }),
      OmegaSpendBudgetExceededError,
      `refused without ${missing}`
    );
    assert.equal(called, 0, `generate did not run without ${missing}`);
  }
});

test("declarations: capabilities, limits and route are forwarded as given, and none is invented", () => {
  const inner: ModelProvider = {
    id: "inner",
    supports: ["text"],
    limits: { outputTokens: { value: 2048, source: "user" } },
    route: { providerId: "acme", endpointId: "api", modelId: "assist-2" },
    async generate() {
      return { content: "ok" };
    }
  };
  const model = logged(inner, () => {});
  assert.deepEqual(model.limits, inner.limits);
  assert.deepEqual(model.route, inner.route);
  assert.equal("capabilities" in model, false);
  for (const field of ["honorsMaxOutputTokens", "hardBudget", "billing"]) {
    assert.equal(field in model, false, `${field} is not claimed when it is not given`);
  }
  const wrapped = logged(chatCompletionsModel({ id: "gateway", baseUrl: "https://llm.internal.example/v1", model: "m" }), () => {});
  assert.equal(wrapped.honorsMaxOutputTokens, true);
  assert.equal(wrapped.billing, "paid");
});

test("media and stream: the stream is used, images are accepted, and tool images can be carried", async () => {
  const calls: { images: number }[] = [];
  const client: VisionClient = {
    async *answerStream(_prompt, images) {
      calls.push({ images });
      yield "The dashboard";
      yield " is green.";
    }
  };
  const chunks: string[] = [];
  const result = await mediaAndStream(client, (text) => chunks.push(text));
  assert.equal(result.content, "The dashboard is green.");
  assert.deepEqual(chunks, ["The dashboard", " is green."]);

  const model = visionModel(client);
  assert.equal(providerSupportsToolResultMedia(model, ["image"]), true, "take_screenshot is offered");
  const textOnly = createOmegaModelProviderAdapter({ id: "text-only", generate: async () => ({ content: "" }) });
  assert.equal(providerSupportsToolResultMedia(textOnly, ["image"]), false, "without it, the tool is hidden");

  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  const withImage = [{ type: "text" as const, text: "And this one?" }, { type: "image" as const, mimeType: "image/png", data: pixel }];
  await runAgent({ name: "Checker", instructions: "Describe.", model: model.id }, withImage, { providers: [model] });
  assert.equal(calls.at(-1)!.images, 1);
  await assert.rejects(
    runAgent({ name: "Checker", instructions: "Describe.", model: textOnly.id }, withImage, { providers: [textOnly] }),
    /Model provider text-only does not support required modalities: image\./
  );
});

test("media and stream: with streaming off, the runtime calls generate instead", async () => {
  let streamed = 0;
  const client: VisionClient = {
    async *answerStream() {
      streamed += 1;
      yield "Green.";
    }
  };
  const model = visionModel(client);
  const events: string[] = [];
  const result = await runAgent({ name: "Checker", instructions: "Describe.", model: model.id }, "Status?", {
    providers: [model],
    streaming: "off",
    run: { onModelStreamEvent: (event) => { events.push(event.kind); } }
  });
  assert.equal(result.content, "Green.");
  assert.equal(streamed, 1);
  assert.equal(events.includes("model.stream.delta"), false);
});
