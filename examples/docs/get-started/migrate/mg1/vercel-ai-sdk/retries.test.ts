// The explicit wrapper retries twice; a 400 is not retried. The no-wrapper fixture runs with
// OMEGA_MODEL_RETRY=off from the docs preload; it is not the factory's application default.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, runAgent } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { failure, NAME } from "./replies.ts";
import { main } from "./retries.ts";

const answer = replyExchange(MODELS.openai, { text: NAME }, { system: "Answer with one name." });

test("two 503s are retried, and the third attempt answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [failure(503), failure(503), answer] }, main);
  assert.equal(result.content, NAME);
  assert.equal(requests.length, 3);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[NAME]]);
});

test("after two retries the run fails with the vendor's error", async (t) => {
  t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: [failure(503), failure(503), failure(503)] }, () =>
    assert.rejects(main(), /503/)
  );
});

test("a 400 is not sent again", async (t) => {
  t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: [failure(400)] }, () => assert.rejects(main(), /400/));
});

test("with the docs preload's OMEGA_MODEL_RETRY=off and no wrapper, the first 503 fails", async () => {
  assert.equal(process.env.OMEGA_MODEL_RETRY, "off");
  await withReplay({ exchanges: [failure(503)] }, () =>
    assert.rejects(runAgent({ name: "Namer", instructions: "Answer with one name.", model: MODELS.openai }, "Name a bakery."), /503/)
  );
});

test("factory defaults allow three refused-request retries, without an explicit wrapper", async () => {
  const { requests, result } = await withReplay({ exchanges: [failure(503), failure(503), failure(503), answer] }, () => {
    // An explicit empty environment excludes the docs preload's retry override.
    const model = createProviderFromModel(MODELS.openai, { env: {} });
    return runAgent({ name: "Namer", instructions: "Answer with one name.", model: model.id }, "Name a bakery.", { providers: [model] });
  });
  assert.equal(result.content, NAME);
  assert.equal(requests.length, 4);
});

test("retry: false allows exactly one attempt even without the docs retry override", async () => {
  const { requests } = await withReplay({ exchanges: [failure(503)] }, () => {
    const model = createProviderFromModel(MODELS.openai, { env: {}, retry: false });
    return assert.rejects(runAgent({ name: "Namer", instructions: "Answer with one name.", model: model.id }, "Name a bakery.", { providers: [model] }), /503/);
  });
  assert.equal(requests.length, 1);
});
