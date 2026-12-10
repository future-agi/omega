// A fake Docker CLI records the argv the sandbox sends and fails `create`, as a CLI with no daemon
// does. That shows the container flags without a daemon, and what a pinned digest refuses.
import assert from "node:assert/strict";
import { appendFile, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DockerSandbox, type DockerExecutableTrust, type DockerSandboxPolicy } from "@omega/core";
import { main } from "./pinned-executable.ts";

async function fakeDocker() {
  const dir = await mkdtemp(join(tmpdir(), "omega-fake-docker-"));
  const log = join(dir, "argv.log");
  const path = join(dir, "docker");
  await writeFile(
    path,
    `#!/bin/sh\necho "$@" >> "${log}"\n` +
      `if [ "$1" = create ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi\n`
  );
  await chmod(path, 0o755);
  const created = async () =>
    (await readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => line.startsWith("create "));
  return { dir, path, created };
}

test("network: none adds --network none; unset gives --network bridge", async () => {
  const docker = await fakeDocker();
  const root = await mkdtemp(join(tmpdir(), "omega-docker-root-"));
  try {
    const base: DockerSandboxPolicy = { mode: "docker", image: "node:22-slim", root, dockerExecutable: docker.path };
    for (const policy of [{ ...base, network: "none" as const }, base]) {
      const result = await new DockerSandbox(policy).run({ command: "node", args: ["--version"] });
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /Cannot connect to the Docker daemon/);
    }
    const [none, unset] = await docker.created();
    assert.match(none!, / --network none /);
    assert.match(unset!, / --network bridge /);
    for (const line of [none!, unset!]) {
      for (const flag of ["--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--pids-limit 256"]) {
        assert.ok(line.includes(flag), `missing ${flag}`);
      }
      assert.ok(line.includes(`-v ${root}:/workspace`));
      assert.ok(line.endsWith("node:22-slim node --version"));
    }
  } finally {
    await rm(docker.dir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("a pinned digest runs the CLI; a changed binary is refused before it runs", async () => {
  const docker = await fakeDocker();
  const roots = await Promise.all([1, 2].map(() => mkdtemp(join(tmpdir(), "omega-docker-root-"))));
  try {
    const first = await main(roots[0]!, docker.path);
    assert.match(first.stderr, /Cannot connect to the Docker daemon/);
    assert.equal((await docker.created()).length, 1);
    assert.match((await docker.created())[0]!, / --network none /);

    await appendFile(docker.path, "# changed\n");
    const refusals: Array<[DockerExecutableTrust, string]> = [
      [{ path: docker.path, sha256: "0".repeat(64) }, `Trusted Docker executable SHA-256 verification failed: ${docker.path} does not match the pinned sha256.`],
      [{ path: docker.path, fileIdentity: { device: 1, inode: 1 } }, `Trusted Docker executable file identity changed: ${docker.path} is no longer the file the sandbox was built with.`]
    ];
    for (const [index, [dockerExecutable, expected]] of refusals.entries()) {
      const sandbox = new DockerSandbox({ mode: "docker", image: "node:22-slim", root: roots[index]!, dockerExecutable });
      // Every command is refused the same way, before a container or a lock on root exists.
      for (const attempt of [1, 2]) {
        await assert.rejects(sandbox.run({ command: "node" }), (error: Error) => {
          assert.ok(!(error instanceof AggregateError), `attempt ${attempt} is the refusal itself`);
          assert.ok(error.message.startsWith(expected), error.message);
          return true;
        });
      }
    }
    assert.equal((await docker.created()).length, 1, "no refused run reached the CLI");
  } finally {
    await rm(docker.dir, { recursive: true, force: true });
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

test("a malformed digest is refused when the sandbox is built", () => {
  assert.throws(
    () =>
      new DockerSandbox({
        mode: "docker",
        image: "node:22-slim",
        root: tmpdir(),
        dockerExecutable: { path: "/usr/bin/docker", sha256: "abc" }
      }),
    /Docker executable SHA-256 must be 64 hexadecimal characters\./
  );
});
