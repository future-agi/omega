// Without a projection the model is sent the token; with one it is not. The run's own tool result
// keeps the full value either way.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./tool-output.ts";
import { main as noKey, recorded } from "./tool-output-no-key.ts";

test("the model reads the token only when there is no projection", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const seen = await noKey();
  assert.match(seen.without!, /"resetToken":"reset-4471"/);
  assert.equal(seen.with!.includes("reset-4471"), false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'without: {"customerId":"C-7","name":"Ana Silva","plan":"pro","resetToken":"reset-4471"}',
    'with projectResultForModel: {"customerId":"C-7","name":"Ana Silva","plan":"pro"}'
  ]);
});

test("the projection changes what the model reads, not what the run returns", async () => {
  const { result } = await withReplay({ exchanges: recorded() }, () => main(true));
  assert.equal((result.toolResults[0]!.content as { resetToken: string }).resetToken, "reset-4471");
});
