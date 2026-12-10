// "Computer use": the wait example against a real Docker daemon. Opt-in: needs the omega-computer-use:local image.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./machine-desktop-wait.ts";

const live = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
test("the terminal command settles and the desktop closes", { skip: !live && "set OMEGA_COMPUTER_USE_DOCKER_LIVE=1 with the omega-computer-use:local image built" }, async () => {
  const result = await main();
  assert.ok(result.settledAfterMs < 5000);
  assert.ok(result.screenshotBytes > 0);
});
