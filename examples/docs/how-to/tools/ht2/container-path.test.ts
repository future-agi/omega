// The Docker helper discovers PATH by default; construction starts no container.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { containerSandbox } from "./run-commands-in-a-sandbox.ts";

test("containerSandbox discovers Docker on PATH and retains an explicit override", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docker-path-")));
  const before = process.env.PATH;
  try {
    const docker = join(dir, "docker");
    writeFileSync(docker, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PATH = dir;
    const discovered = containerSandbox(dir);
    assert.equal(Reflect.get(discovered, "dockerExecutable").path, docker);
    assert.equal(Object.hasOwn(Reflect.get(discovered, "policy"), "dockerExecutable"), false);
    const explicit = containerSandbox(dir, "/opt/omega-docs/docker");
    assert.equal(Reflect.get(explicit, "dockerExecutable").path, "/opt/omega-docs/docker");
  } finally {
    if (before === undefined) delete process.env.PATH;
    else process.env.PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
