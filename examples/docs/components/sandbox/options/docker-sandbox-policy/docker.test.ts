// DockerSandbox, with no container started: the file tools are confined on the host like
// LocalSandbox, and the Docker-only fields are validated when the sandbox is built. The Docker CLI
// is named by an absolute path, so the test does not depend on Docker being installed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./docker.ts";

test("file tools follow the local rules; bad Docker fields throw at construction", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main("/opt/omega-docs/no-docker-here"), [
    "writeFile notes.md: ok",
    "writeFile ../x: Sandbox path escapes root: ../x",
    "readFile .env: Sandbox anti-leak policy forbids read of protected path: .env",
    "containerWorkspaceRoot src: Docker container workspace root must be a normalized absolute POSIX path below /.",
    "dockerExecutable docker: Docker executable must be a normalized absolute path."
  ]);
});
