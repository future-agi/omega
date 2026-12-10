// mode: none and no policy build a sandbox that refuses everything, local runs on the host, docker
// needs an image, and remote needs a registered provider (this script registers none).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./mode.ts";

test("each mode builds its sandbox, or throws the factory's error", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "no policy: none sandbox, run refused: Sandbox execution is disabled for this agent.",
    "none: none sandbox, run refused: Sandbox execution is disabled for this agent.",
    "local: local sandbox, ran ls, exit 0",
    "docker, no image: createSandbox threw: Docker sandbox requires image and root.",
    "remote, no provider: createSandbox threw: Remote sandbox requires a provider (one of: none registered)."
  ]);
});
