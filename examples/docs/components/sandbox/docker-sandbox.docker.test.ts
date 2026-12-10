// The sandbox page, in a real container: DockerSandbox on the local Docker daemon. A file the host
// writes is visible at /workspace, the container's root filesystem is read-only, `network: "none"`
// leaves it offline, and the command runs as your host uid. With a live model as well, an agent's
// shell tool runs its command in that container.
//
//   OMEGA_DOCS_DOCKER=1 node --import tsx --test examples/docs/components/sandbox/docker-sandbox.docker.test.ts
//
// Needs Docker (or Colima) with the alpine image (docker pull alpine). The workspace is made under
// the repository's ignored .omega/ directory, because Colima shares only your home directory with the
// VM. Set DOCKER_PATH if docker is not at /usr/local/bin/docker or /opt/homebrew/bin/docker. Add
// OMEGA_DOCS_LIVE=1 and OMEGA_VERTEX_CREDS for the agent test.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DockerSandbox, runAgent, tool, type DockerSandboxPolicy } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";
import { networkGuardInstalled } from "@omega/core/testing";

// Passed as found: Homebrew's and Docker Desktop's docker are symlinks, which the sandbox resolves.
const DOCKER = process.env.DOCKER_PATH ?? ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/usr/bin/docker"].find((path) => existsSync(path));
const skip = process.env.OMEGA_DOCS_DOCKER !== "1"
  ? "set OMEGA_DOCS_DOCKER=1 to run against the local Docker daemon"
  : networkGuardInstalled()
    ? "the snippet runner blocks the network; run this file with node --import tsx --test"
    : DOCKER === undefined ? "no docker executable found; set DOCKER_PATH" : undefined;

async function workspace(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const base = fileURLToPath(new URL("../../../../.omega/docs-docker/", import.meta.url));
  mkdirSync(base, { recursive: true });
  const root = await mkdtemp(join(base, "ws-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function policy(root: string): DockerSandboxPolicy {
  return { mode: "docker", image: "alpine:3", root, network: "none", inheritEnv: false, dockerExecutable: DOCKER! };
}

test("DockerSandbox runs commands in a read-only, offline container that sees the workspace", { skip }, async (t) => {
  const root = await workspace(t);
  const sandbox = new DockerSandbox(policy(root));
  await sandbox.writeFile("notes/todo.md", "- ship the docs\n");
  const read = await sandbox.run({ command: "cat", args: ["/workspace/notes/todo.md"] });
  const uid = await sandbox.run({ command: "id", args: ["-u"] });
  const rootfs = await sandbox.run({ command: "touch", args: ["/etc/omega"] });
  const offline = await sandbox.run({ command: "wget", args: ["-q", "-T", "3", "-O", "-", "http://example.com"] });
  const writes = await sandbox.run({ command: "sh", args: ["-c", "echo done > /workspace/out.txt"] });

  liveLog(`cat notes/todo.md: ${read.stdout.trim()} (exit ${read.exitCode})`);
  liveLog(`id -u: ${uid.stdout.trim()} (host uid ${process.getuid?.()})`);
  liveLog(`touch /etc/omega: exit ${rootfs.exitCode} ${rootfs.stderr.trim()}`);
  liveLog(`wget example.com: exit ${offline.exitCode} ${offline.stderr.trim()}`);
  liveLog(`write /workspace/out.txt: exit ${writes.exitCode}; host reads "${(await sandbox.readFile("out.txt")).trim()}"`);
  assert.equal(read.stdout, "- ship the docs\n");
  assert.equal(uid.stdout.trim(), String(process.getuid?.()));
  assert.notEqual(rootfs.exitCode, 0, "the container's root filesystem is read-only");
  assert.notEqual(offline.exitCode, 0, "network none leaves the container offline");
  assert.equal(writes.exitCode, 0);
  assert.equal((await sandbox.readFile("out.txt")).trim(), "done");
});

const live = liveModel();

test("an agent's shell tool runs a real model's command in the container", { skip: skip ?? live.skip }, async (t) => {
  const root = await workspace(t);
  const shell = tool({
    name: "shell",
    description: "Run one shell command in the workspace container (Alpine Linux, offline). Returns stdout.",
    inputSchema: { command: "string" },
    execute: async ({ command }: { command: string }, context) => {
      const ran = await context.sandbox.run({ command: "sh", args: ["-c", command] });
      return { exitCode: ran.exitCode, stdout: ran.stdout.slice(0, 2000), stderr: ran.stderr.slice(0, 500) };
    }
  });
  const result = await runAgent(
    { name: "Ops", instructions: "Use the shell tool to find facts; never guess. Answer in one sentence.", model: live.id!, tools: [shell] },
    "Which Linux distribution and version does the container run? Read /etc/os-release.",
    { providers: [live.provider!], sandboxFactory: () => new DockerSandbox(policy(root)) }
  );
  liveLog(`model: ${live.label}`);
  for (const call of result.toolResults) liveLog(`${call.name} ok=${call.ok} ${JSON.stringify(call.content).slice(0, 160)}`);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.ok(result.toolResults.some((call) => call.name === "shell" && call.ok && JSON.stringify(call.content).includes("Alpine")));
  assert.match(liveText(result.content), /Alpine/i);
});
