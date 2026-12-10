// Exercise the published TypeScript example with the keyless deploy quickstart over loopback.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";
import { streamReply } from "./stream.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const project = fileURLToPath(new URL("../omega-deploy/support-bot/", import.meta.url));

test("the keyless examples read saved chat from the root mount", { timeout: 60_000 }, async (t) => {
  const parent = path.join(root, ".omega");
  await mkdir(parent, { recursive: true });
  const temp = await mkdtemp(path.join(parent, "docs-langgraph-stream-"));
  const tokenFile = path.join(temp, "token");
  const child = spawn(process.execPath, [path.join(root, "packages/cli/dist/index.js"), "serve",
    "--project", project, "--host", "127.0.0.1", "--port", "0", "--store", path.join(temp, "runs.sqlite"),
    "--token-file", tokenFile, "--create-token-file"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: temp, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_OPTIONS: process.env.NODE_OPTIONS }
  });
  const exited = once(child, "exit");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let stdout = "";
      timer = setTimeout(() => reject(new Error("omega serve did not report a loopback URL")), 30_000);
      child.stdout.on("data", (part: Buffer) => {
        stdout += part.toString();
        const match = /URL\s+(http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
        if (match !== null) resolve(match[1]!);
      });
      child.stderr.resume();
      child.once("exit", (code) => reject(new Error(`omega serve exited before reporting a URL (${code})`)));
      child.once("error", reject);
    });
    await t.test("streams the reply and reads the saved pair", async () => {
      const { reply, messages } = await streamReply(url, (await readFile(tokenFile, "utf8")).trim());
      assert.match(reply, /^Echo: /);
      assert.deepEqual(messages.map(({ type, content }) => [type, content]), [["human", "hello"], ["ai", reply]]);
      assert.equal(new Set(messages.map(({ id }) => id)).size, 2);
    });
    const sdkDir = process.env.LANGGRAPH_JS_SDK_DIR;
    await t.test("the pinned SDK example reconnects and edits the saved message", {
      skip: sdkDir === undefined && "Set LANGGRAPH_JS_SDK_DIR to a project with @langchain/langgraph-sdk@1.17.0"
    }, async () => {
      const modules = path.join(sdkDir!, "node_modules");
      const packageJson = JSON.parse(await readFile(path.join(modules, "@langchain/langgraph-sdk/package.json"), "utf8"));
      assert.equal(packageJson.version, "1.17.0");
      const script = path.join(temp, "resume.mjs");
      await symlink(modules, path.join(temp, "node_modules"), "dir");
      await copyFile(path.join(root, "examples/docs/_fixtures/langgraph-agent-stream/resume.mjs"), script);
      const { stdout } = await promisify(execFile)(process.execPath, [script, url, tokenFile], { timeout: 40_000 });
      assert.deepEqual(stdout.trim().split("\n"), ["stored replay: ready", "rejoined: 4 saved messages", "edit: interrupted, next=final"]);
    });
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { await exited; } finally {
      clearTimeout(kill);
      await rm(temp, { recursive: true, force: true });
    }
  }
});
