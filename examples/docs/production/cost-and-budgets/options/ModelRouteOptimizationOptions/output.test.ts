// The route output script runs each example with the replies it needs, and prints its lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXAMPLES, main } from "./output.ts";

for (const name of Object.keys(EXAMPLES)) {
  test(`output.ts ${name} prints the example's lines`, async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { requests } = await main(name);
    assert.ok(log.mock.calls.length > 0);
    assert.equal(requests.length, 7 * EXAMPLES[name]!.batches);
  });
}
