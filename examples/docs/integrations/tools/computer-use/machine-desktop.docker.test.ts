// "Computer use": the machine desktop example against a real Docker daemon. Opt-in: needs the omega-computer-use:local image.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { main } from "./machine-desktop.ts";

const live = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
test("the machine desktop starts, takes a screenshot and leaves no container", { skip: !live && "set OMEGA_COMPUTER_USE_DOCKER_LIVE=1 with the omega-computer-use:local image built" }, async () => {
  const result = await main();
  assert.equal(result.started, true);
  assert.deepEqual(result.screen, { width: 1280, height: 800 });
  assert.ok(result.screenshotBytes > 0);
  assert.equal(execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${result.nonce}`], { encoding: "utf8" }).trim(), "");
});
