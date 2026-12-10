// inheritEnv, env, secretEnv: the default starts from a minimal environment; true passes the
// parent's variables through; secretEnv copies named variables back in; a command's env wins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./environment.ts";

test("each environment option changes what the command sees", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "inheritEnv unset   DEMO_TOKEN=unset REGION=unset",
    "inheritEnv: true   DEMO_TOKEN=demo-token REGION=unset",
    "+ secretEnv, env   DEMO_TOKEN=demo-token REGION=eu",
    "command env        DEMO_TOKEN=unset REGION=us"
  ]);
});
