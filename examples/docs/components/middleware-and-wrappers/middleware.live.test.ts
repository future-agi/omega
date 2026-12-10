// The middleware-and-wrappers page, live: the smallest example's maskEmails wrapper around a real
// model. A recording wrapper inside it shows what reached the vendor: the address never did.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/middleware-and-wrappers/middleware.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelProviderDeclaration, runAgent, type ModelProvider } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";
import { maskEmails } from "./smallest-example.ts";

const live = liveModel();

function recording(inner: ModelProvider, sent: string[]): ModelProvider {
  return {
    id: inner.id,
    supports: inner.supports,
    ...modelProviderDeclaration(inner),
    generate: (request) => {
      for (const message of request.messages) if (typeof message.content === "string") sent.push(message.content);
      return inner.generate(request);
    }
  };
}

test("a real model answers, and the email address never reaches it", { skip: live.skip }, async () => {
  const sent: string[] = [];
  const provider = maskEmails(recording(live.provider!, sent));
  const calls: string[] = [];
  const result = await runAgent(
    { name: "Support", instructions: "Help with account problems. Answer in two sentences.", model: provider.id },
    "My login ada@example.com is locked. Can you help?",
    {
      providers: [provider],
      middleware: [{ name: "count", beforeModel: () => { calls.push("model"); } }]
    }
  );

  liveLog(`model: ${live.label}`);
  liveLog(`sent to the model: ${sent.find((text) => text.includes("locked"))}`);
  liveLog(`middleware saw ${calls.length} model call(s)`);
  liveLog(`answer: ${result.content}`);
  assert.ok(sent.some((text) => text.includes("[email]")));
  assert.ok(!sent.some((text) => text.includes("ada@example.com")));
  assert.equal(calls.length, 1);
  assert.ok(result.content.length > 0);
});
