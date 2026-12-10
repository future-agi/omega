// Run commands in a sandbox, in Docker: the page's containerSandbox() against a real Docker daemon,
// with the node:22-slim image. Each command runs in a fresh container with the workspace mounted,
// no network and none of this process's environment. The last test hands the sandbox to an agent on
// a real model that reliably calls tools: Vertex AI, or a local model larger than 3B through
// OMEGA_DOCS_LIVE_OLLAMA. On qwen2.5:3b the agent answered from notes.txt without running
// `node -v`, and that test failed.
//
//   docker pull node:22-slim
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox.docker.test.ts
//
// The workspace is made under the repository's ignored .omega/ folder, because Docker Desktop and
// Colima share only your home directory with containers by default.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { REPO_ROOT, liveSkip } from "../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { containerSandbox, logEachCommand, shellTools } from "./run-commands-in-a-sandbox.ts";

function dockerPath(): string | undefined {
  try {
    // Passed as found: Homebrew's docker is a symlink, which the sandbox resolves to its real file.
    const path = execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();
    execFileSync(path, ["image", "inspect", "node:22-slim"], { stdio: "ignore" });
    return path;
  } catch {
    return undefined;
  }
}

const docker = liveSkip() === undefined ? dockerPath() : undefined;
const skip = liveSkip() ?? (docker === undefined ? "needs a running Docker daemon and the node:22-slim image" : undefined);

function workspace(): string {
  const base = join(REPO_ROOT, ".omega", "docker-sandbox");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "ws-"));
  writeFileSync(join(dir, "notes.txt"), "built in a container\n");
  return dir;
}

test("a command sees the mounted workspace, and runs in the image's Node", { skip }, async () => {
  const sandbox = containerSandbox(workspace(), docker);
  const read = await sandbox.run({ command: "cat", args: ["notes.txt"] });
  const node = await sandbox.run({ command: "node", args: ["--version"] });
  liveLog(`cat notes.txt: exit ${read.exitCode}, ${read.stdout.trim()}`);
  liveLog(`node --version: exit ${node.exitCode}, ${node.stdout.trim()}`);
  assert.equal(read.stdout.trim(), "built in a container");
  assert.match(node.stdout.trim(), /^v22\./);
});

test("no network inside the container, and none of this process's environment", { skip }, async () => {
  process.env.DEPLOY_TOKEN = "parent-secret";
  const sandbox = containerSandbox(workspace(), docker);
  const net = await sandbox.run({ command: "node", args: ["-e", "fetch('https://example.com').then(() => console.log('reached'), (e) => { console.log('blocked: ' + e.cause?.code); process.exit(3); })"] });
  const env = await sandbox.run({ command: "sh", args: ["-c", "echo token=${DEPLOY_TOKEN:-unset}"] });
  liveLog(`fetch: exit ${net.exitCode}, ${net.stdout.trim()}`);
  liveLog(`env: ${env.stdout.trim()}`);
  assert.equal(net.exitCode, 3);
  assert.equal(env.stdout.trim(), "token=unset");
});

const live = liveModel();

test("an agent on a real model runs its shell commands in the container", { skip: skip ?? live.skip }, async (t) => {
  const dir = workspace();
  const commands: string[] = [];
  t.mock.method(console, "log", (line: string) => commands.push(line));
  const result = await runAgent(
    { name: "Build helper", instructions: "Use the shell to answer. Run every command you need in one turn.", model: live.id!, tools: shellTools },
    "Which Node.js version does the shell have, and what does notes.txt say?",
    { providers: [live.provider!], sandboxFactory: () => containerSandbox(dir, docker), approveTool: logEachCommand }
  );
  t.mock.restoreAll();
  liveLog(`model: ${live.label}`);
  for (const line of commands) liveLog(line);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.match(liveText(result.content), /v?22\./);
  assert.match(liveText(result.content), /built in a container/i);
});
