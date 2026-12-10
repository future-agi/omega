// The output script serves each example the replies its runs need, and prints what the example prints.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXAMPLES, main } from "./output.ts";

for (const name of Object.keys(EXAMPLES)) {
  test(`output.ts ${name} runs every recorded reply and prints the example's lines`, async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { result, requests } = await main(name);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), result);
    assert.equal(requests.length, EXAMPLES[name]!.replies.length);
  });
}
