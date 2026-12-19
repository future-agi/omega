// Install the packaged VSIX into a temporary directory and send its first prompt through the
// bundled ACP server. This deliberately uses ACP's deterministic echo backend: it proves the
// artifact can launch in an external workspace without credentials, while extension.test.ts
// covers the governed permission and diff path with a controlled backend.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

function argumentValue(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || index + 1 >= process.argv.length) {
    throw new Error(`Missing ${name} <path>`);
  }
  return process.argv[index + 1];
}

const vsixPath = path.resolve(argumentValue("--vsix"));
const root = mkdtempSync(path.join(tmpdir(), "omega-vscode-smoke-"));
const extracted = path.join(root, "unpacked");
const workspace = path.join(root, "workspace");
mkdirSync(workspace);

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function requireFile(filePath) {
  statSync(filePath);
  return filePath;
}

function requireOne(filePaths) {
  for (const filePath of filePaths) {
    try {
      return requireFile(filePath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  throw new Error(`Missing all expected files: ${filePaths.join(", ")}`);
}

async function runAcpFirstPrompt(bundlePath) {
  const child = spawn(process.execPath, [bundlePath, "--echo-test"], {
    cwd: workspace,
    env: { ...process.env, OMEGA_ACP_ECHO_TEST: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages = [];
  const waiters = [];
  let buffer = "";
  let stderr = "";
  let exited = false;

  const rejectWaiters = (error) => {
    while (waiters.length > 0) waiters.shift().reject(error);
  };
  const dispatch = (message) => {
    for (let index = 0; index < waiters.length; index += 1) {
      if (waiters[index].predicate(message)) {
        const waiter = waiters.splice(index, 1)[0];
        waiter.resolve(message);
        return;
      }
    }
    messages.push(message);
  };

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) continue;
      dispatch(JSON.parse(line));
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.once("error", (error) => rejectWaiters(error));
  child.once("exit", (code, signal) => {
    exited = true;
    rejectWaiters(
      new Error(`Bundled ACP exited before replying (code=${code}, signal=${signal}): ${stderr}`),
    );
  });

  const waitFor = (predicate) => {
    const queued = messages.findIndex(predicate);
    if (queued >= 0) return Promise.resolve(messages.splice(queued, 1)[0]);
    if (exited) return Promise.reject(new Error(`Bundled ACP exited: ${stderr}`));
    return new Promise((resolve, reject) => waiters.push({ predicate, resolve, reject }));
  };
  const request = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const response = await waitFor((message) => message.jsonrpc === "2.0" && message.id === id);
    if (response.error) throw new Error(`${method} failed: ${JSON.stringify(response.error)}`);
    return response.result;
  };

  try {
    const initialized = await request(1, "initialize", {
      protocolVersion: 1,
      clientInfo: { name: "omega-vscode-smoke", version: "1.0.0" },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
    });
    assert.equal(initialized.agentInfo?.name, "omega-acp");

    const session = await request(2, "session/new", {
      cwd: workspace,
      mode: "default",
      mcpServers: [],
    });
    assert.match(session.sessionId, /^acp_/);

    const prompt = "Say hello from the installed Omega extension";
    const resultPromise = request(3, "session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: prompt }],
    });
    const update = await waitFor(
      (message) =>
        message.method === "session/update" &&
        message.params?.update?.sessionUpdate === "agent_message_chunk",
    );
    assert.match(
      update.params.update.content.text,
      new RegExp(prompt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    const result = await resultPromise;
    assert.equal(result.stopReason, "end_turn");

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "shutdown", params: {} })}\n`,
    );
  } finally {
    if (!exited) child.kill("SIGTERM");
    await new Promise((resolve) => child.once("close", resolve));
  }
}

function extractVsix() {
  try {
    execFileSync("unzip", ["-q", vsixPath, "-d", extracted]);
    return;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  execFileSync("python3", [
    "-I",
    "-c",
    "import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])",
    vsixPath,
    extracted,
  ]);
}

try {
  extractVsix();
  const extensionRoot = path.join(extracted, "extension");
  const manifest = readJson(path.join(extensionRoot, "package.json"));
  assert.equal(manifest.name, "omega-vscode");
  assert.equal(manifest.publisher, "future-agi");
  assert.equal(manifest.private, undefined, "published extension must not be private");
  const bundle = requireFile(path.join(extensionRoot, "dist", "omega-acp.mjs"));
  requireFile(path.join(extensionRoot, "dist", "extension.js"));
  requireOne([path.join(extensionRoot, "README.md"), path.join(extensionRoot, "readme.md")]);
  requireOne([path.join(extensionRoot, "LICENSE"), path.join(extensionRoot, "LICENSE.txt")]);
  await runAcpFirstPrompt(bundle);
  process.stdout.write(
    "vscode-extension-smoke: installed VSIX launched bundled ACP and completed the first prompt\n",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
