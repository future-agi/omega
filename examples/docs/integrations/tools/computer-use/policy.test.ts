// "Computer use": the policy example prints one decision per action. No desktop, no model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./policy.ts";

test("the policy allows, asks about or refuses each action before it runs", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "screenshot: allow (low-risk 'screenshot' is below the approval threshold)",
    "wait 500ms: allow (low-risk 'wait' is below the approval threshold)",
    "scroll down 3 at 640,400: ask (medium-risk 'scroll' needs approval (threshold medium))",
    "click 640,400: ask (medium-risk 'click' needs approval (threshold medium))",
    "drag 10,10 to 300,300: deny ('drag' actions are not allowed by this policy)",
    "open_app terminal: deny ('terminal' is not an allowed app; allowed: editor)",
    "screenshot during a take-over: deny (a person has control of the desktop; wait until they hand it back)",
    "click 1400,10: x must be an integer from 0 to 1279 (the screen is 1280x800); got 1400"
  ]);
});
