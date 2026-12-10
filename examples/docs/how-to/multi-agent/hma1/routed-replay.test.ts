// routed-replay.ts is a re-export of @omega/core/testing: the same functions, so a how-to that still
// imports it replays exactly as one that imports the package.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as core from "@omega/core/testing";
import { lastUserText, withRoutedReplay } from "./routed-replay.ts";

test("routed-replay.ts re-exports withRoutedReplay and lastUserText from @omega/core/testing", () => {
  assert.equal(withRoutedReplay, core.withRoutedReplay);
  assert.equal(lastUserText, core.lastUserText);
});
