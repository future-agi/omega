// ContainerSandboxExecInput against a stand-in Docker CLI: each command gets its own `docker run`,
// `network` overrides the provider's `none` for one command, `cwd`, `env`, `envPassthrough` and
// `stdin` land on that command's flags, a passthrough value travels in the CLI's environment and
// never on its argv, and `extraRunArgs` is refused before the CLI is called.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./exec-overrides-no-key.ts";
import { COMMANDS } from "./exec-overrides.ts";

test("per-command overrides land on that command's run line only", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { outcomes, flags, env, calls } = await main();
  assert.deepEqual(outcomes, { defaults: "daemon_unavailable", overrides: "daemon_unavailable", extraRunArgs: "invalid_config" });
  assert.equal(flags.length, 2, "extraRunArgs never reached the CLI");
  const [defaults, overrides] = flags as [string, string];

  assert.match(defaults, / --network none /, "the provider's default network");
  assert.ok(!defaults.includes(" -i "), "no stdin: not interactive");
  assert.match(defaults, / -w \/workspace node:22-slim node --version$/);
  assert.ok(!defaults.includes("--env"), "no environment beyond the image's own");

  assert.match(overrides, / --network bridge /, "network overrides the default for this command");
  assert.match(overrides, / -i /, "stdin attaches standard input");
  assert.match(overrides, / -w \/workspace\/app /, "cwd is inside the mounted workspace");
  assert.match(overrides, / --env NODE_ENV=production --env NPM_TOKEN node:22-slim npm ci$/);
  assert.ok(!calls.some((line) => line.includes("npm-demo-token")), "a passthrough value is never on an argv");
  assert.deepEqual(env, ["NPM_TOKEN=", "NPM_TOKEN=npm-demo-token"], "the CLI receives the passed-through value in its environment");

  for (const line of flags) {
    for (const flag of ["--memory 1g", "--memory-swap 1g", "--cpus 2", "--pids-limit 128", "--read-only", "--tmpfs /tmp:rw,size=64m", "--tmpfs /omega-build:rw,exec,nosuid,nodev,size=256m", "--cap-drop ALL", "--security-opt no-new-privileges", "--user 1000:1000"]) {
      assert.ok(line.includes(flag), `provider option ${flag} on every command`);
    }
  }
  assert.equal(COMMANDS.extraRunArgs!.extraRunArgs![0], "--privileged");
  assert.equal(log.mock.calls.length, 5);
});
