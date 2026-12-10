// Each preset expands to the policy the page's table lists; true is "workspace", false and "off" are off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./presets.ts";

test("presets expand to full memory policies", async (t) => {
  t.mock.method(console, "log", () => {});
  const writes = '"writeUserMessages":true,"writeAssistantMessages":true';
  assert.deepEqual(await main(), [
    `"session": {"enabled":true,"scopes":["session","agent"],"topK":6,${writes}}`,
    `"workspace": {"enabled":true,"scopes":["workspace","agent","session"],"topK":8,${writes}}`,
    `"personal": {"enabled":true,"scopes":["user","agent","session"],"topK":8,${writes}}`,
    `"enterprise": {"enabled":true,"scopes":["org","workspace","agent","session"],"topK":12,${writes}}`,
    '"off": {"enabled":false,"scopes":[]}',
    `true: {"enabled":true,"scopes":["workspace","agent","session"],"topK":8,${writes}}`,
    'false: {"enabled":false,"scopes":[]}'
  ]);
});
