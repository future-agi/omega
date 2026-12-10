// "Computer use": the vendor-native mapping example. No desktop, no model, no key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./native-mapping.ts";

test("each vendor's tool entry, and its calls mapped to the controller's actions", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'anthropic tool: "computer_toolset_20260801"',
    'openai tool: {"type":"computer"}',
    'gemini tool: {"computer_use":{"environment":"ENVIRONMENT_DESKTOP","excluded_predefined_functions":["mouse_down","mouse_up","key_down","key_up"]}}',
    "anthropic left_click [640, 400] -> click 640,400",
    "openai keypress [CTRL, S] -> key CTRL+s",
    "gemini click (500, 500) -> click 640,400",
    'gemini type + press_enter -> type "ls", key Return'
  ]);
});
