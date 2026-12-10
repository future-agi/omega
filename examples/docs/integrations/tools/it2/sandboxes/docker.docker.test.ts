// DockerSandbox against a real container runtime. The live tests run when a runtime answers (the
// probe starts one throwaway alpine container) and are skipped otherwise; the other tests always run.
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts --test \
//     examples/docs/integrations/tools/it2/sandboxes/docker.docker.test.ts
//
// Set OMEGA_TEST_DOCKER_BIN to the docker binary's absolute path when it is not on PATH. The workspace
// is under .omega/tmp in the repository, which Colima shares with containers (its temp folder is not).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { isContainerRuntimeAvailable } from "@omega/core";
import { main } from "./docker.ts";
import { main as unsharedRoot } from "./docker-unshared-root.ts";

// Passed as found: Homebrew's docker is a symlink, which the sandbox resolves to its real file.
const DOCKER = process.env.OMEGA_TEST_DOCKER_BIN
  ?? (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "docker")).find((file) => existsSync(file));
const live = DOCKER !== undefined && (await isContainerRuntimeAvailable({ binaryPath: DOCKER, image: "alpine:3.19", timeoutMs: 30_000 })).available;
let remapped = false;
if (live) {
  try {
    const options: unknown = JSON.parse(execFileSync(DOCKER!, ["info", "--format", "{{json .SecurityOptions}}"],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] }));
    remapped = Array.isArray(options) && options.some((entry: unknown) =>
      typeof entry === "string" && (entry === "name=userns" || entry.startsWith("name=userns,")));
  } catch { /* Detection failure leaves the normal example contract in place. */ }
}
const REMAPPED = "DockerSandbox root <root> is not usable on this Docker daemon: it runs with " +
  "user-namespace remapping (userns-remap), so a container running as your user is a different user on the host " +
  "and cannot read or write the folder. Set userNamespace: \"host\" in the sandbox policy to run its containers in " +
  "the host's user namespace as your user, or use a Docker daemon without userns-remap.";

const UNSHARED = "DockerSandbox root <root> is not shared with the Docker runtime: a file written there on the host is " +
  "missing at /workspace inside the container, so commands would run on an empty folder and their writes would " +
  "not reach the host. Share the folder, or move root under one the runtime already shares. Colima shares only " +
  "your home folder by default: run `colima stop`, then `colima start --edit`, and list the folder under `mounts` " +
  "with `writable: true`, next to your home folder. Docker Desktop: add it in Settings > Resources > File sharing.";

test("with no runtime, the example says why and starts nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { probe } = await main("/nonexistent/docker");
  assert.equal(probe.available, false);
  assert.match(String(log.mock.calls[0]!.arguments[0]), /^no container runtime: /);
  assert.equal(log.mock.calls.length, 1);
});

test("PDK-EXAMPLE-LIVE: normal four lines or one userns refusal", { skip: !live && "no container runtime answered" }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  let result: Awaited<ReturnType<typeof main>> | undefined;
  await assert.doesNotReject(async () => { result = await main(DOCKER, "alpine:3.19"); },
    "PDK-EXAMPLE-LIVE: a remapped root is reported, not an uncaught permission failure");
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  if (lines[0]?.startsWith("refused: ")) {
    assert.equal(remapped, true, "refusal is only allowed on a userns-remapped daemon");
    assert.deepEqual(lines.map((line) => line.replace(/DockerSandbox root .*? is not usable/, "DockerSandbox root <root> is not usable")),
      [`refused: ${REMAPPED}`]);
    return;
  }
  assert.equal(lines.length, 4);
  assert.match(lines[0]!, /^runs on: Linux, alpine 3\.19\.\d+$/);
  assert.equal(lines[1], "wrote: out.txt; host sees: built");
  assert.match(lines[2]!, /^network: exit code [1-9]\d*, wget: bad address 'example\.com'$/);
  assert.equal(lines[3], "sleep 30 with a 2 s limit: timedOut true");
  assert.notEqual(result!.net!.exitCode, 0);
});

test("with a missing Docker CLI, the share check example reports the CLI for both folders", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await unsharedRoot("/nonexistent/docker");
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^under \.omega\/tmp: Docker executable \/nonexistent\/docker is missing or not executable \(ENOENT\)\./);
  assert.match(lines[1]!, /^under the temp folder: Docker executable \/nonexistent\/docker is missing or not executable \(ENOENT\)\./);
});

test("live: a shared root runs; a root the runtime does not share fails before the command, saying how to share it", { skip: !live && "no container runtime answered" }, async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await unsharedRoot(DOCKER, "alpine:3.19");
  assert.ok(lines[0] === "under .omega/tmp: the container sees root" ||
    (remapped && lines[0] === `under .omega/tmp: ${REMAPPED}`), lines[0]);
  // Native Linux Docker shares every host folder; Colima shares only the home folder.
  assert.ok(
    lines[1] === "under the temp folder: the container sees root" || lines[1] === `under the temp folder: ${UNSHARED}` ||
      (remapped && lines[1] === `under the temp folder: ${REMAPPED}`),
    lines[1]
  );
});
