// Template: an integration test. CI has no vendor keys, so it replays the vendor's recorded
// responses; the page carries evidence=ci-replay ("Tested in CI against fixture responses").
// Assert the vendor-specific parts of the request too, such as the key header.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_KEY_ENV } from "../../_shared/models.ts";
import { withDefaultServerTools, withReplay } from "../../_shared/replay-fetch.ts";
import { main } from "./anthropic.ts";

test("the agent runs on Anthropic's Messages API", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay(withDefaultServerTools("anthropic/tool-call"), main);

  assert.equal(result.content, "27 + 15 = 42.");
  assert.equal(requests[0]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(requests[0]!.headers["anthropic-version"], "2023-06-01");
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.output), ['{"sum":42}']);
});

test(`the key is read from ${MODEL_KEY_ENV.anthropic}`, async (t) => {
  t.mock.method(console, "log", () => {});
  t.after(() => { delete process.env[MODEL_KEY_ENV.anthropic]; });
  process.env[MODEL_KEY_ENV.anthropic] = "placeholder-key";
  const { requests } = await withReplay(withDefaultServerTools("anthropic/tool-call"), main);
  assert.equal(requests[0]!.headers["x-api-key"], "<redacted>");
});
