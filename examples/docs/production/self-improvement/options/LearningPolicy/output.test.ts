// The output script uses every recorded reply of each example and prints the example's lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXAMPLES, main } from "./output.ts";

for (const name of Object.keys(EXAMPLES)) {
  test(`output.ts ${name} prints the example's lines`, async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { result, requests } = await main(name);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), result);
    assert.equal(requests.length, EXAMPLES[name]!.runs * 2);
  });
}
