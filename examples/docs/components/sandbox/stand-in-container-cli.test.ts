// The stand-in Docker CLI the container examples run against: it records each call, answers
// `inspect` with "No such container" and `ps` with nothing, fails every other call as a CLI with no
// daemon does, and reports the watched variables it saw on each `run`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { standInContainerCli } from "./stand-in-container-cli.ts";

test("the stand-in records calls and answers like a CLI with no daemon", async () => {
  const cli = await standInContainerCli(["DEMO_VALUE"]);
  try {
    const run = (args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(cli.path, args, { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
    const inspect = run(["inspect", "--type", "container", "box"]);
    assert.equal(inspect.status, 1);
    assert.match(inspect.stderr, /No such container: box/);
    assert.equal(run(["ps", "-aq"]).status, 0);
    const started = run(["run", "--name", "box", "--label", "a=b", "--network", "none", "-v", "/tmp/x:/workspace", "alpine", "true"], { DEMO_VALUE: "seen" });
    assert.equal(started.status, 1);
    assert.match(started.stderr, /Cannot connect to the Docker daemon/);
    assert.deepEqual(await cli.runFlags(), ["run --network none alpine true"]);
    assert.deepEqual(await cli.runEnv(), ["DEMO_VALUE=seen"]);
    assert.equal((await cli.calls()).length, 3);
  } finally {
    await cli.remove();
  }
});
