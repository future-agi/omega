// sandboxFactory: the tool's write outside the root fails inside the tool, the model reads the
// refusal as a failed tool result, and its second write lands inside the root.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./agent-sandbox.ts";
import { RECORDED, main as noKey } from "./agent-sandbox-no-key.ts";

test("a tool that writes through context.sandbox is confined to the sandbox root", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.deepEqual(
    result.toolResults.map((r) => [r.name, r.ok, r.error ?? null]),
    [
      ["save_note", false, "Sandbox path escapes root: ../shopping.txt"],
      ["save_note", true, null]
    ]
  );
  assert.match(requests[1]!.view.toolResults[0]!.output, /Sandbox path escapes root: \.\.\/shopping\.txt/);
});

test("the no-key runner prints each tool result and the saved file", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "save_note failed: Sandbox path escapes root: ../shopping.txt",
    "save_note ok",
    "notes/shopping.txt: buy milk"
  ]);
});
