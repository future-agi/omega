// The no-connection fix: every request of the provider goes through the `fetch` you pass, so a
// fetch that routes through your proxy carries the whole run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./proxy.ts";

test("the provider sends every request through the fetch it was given", async () => {
  const seen: string[] = [];
  const throughProxy: typeof fetch = (input, init) => {
    seen.push(String(input instanceof Request ? input.url : input));
    return globalThis.fetch(input, init); // the test's replay stands in for the proxy
  };
  const answer = "Lisbon is the capital of Portugal.";
  // A route that needs a key refuses before it sends anything when none is set, whatever fetch it was given.
  const savedKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-example-key-for-the-proxy-test";
  let result: Awaited<ReturnType<typeof main>>;
  try {
    ({ result } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: answer })] }, () => main(throughProxy)));
  } finally {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  }
  assert.equal(result, answer);
  assert.deepEqual(seen, ["https://api.openai.com/v1/responses"]);
});
