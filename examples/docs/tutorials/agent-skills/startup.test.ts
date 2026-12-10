import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

test("the exact README live invocation resolves the SDK before its first model request", () => {
  const readme = readFileSync(new URL("./README.md", import.meta.url), "utf8").replace(/\\\n\s*/g, " ");
  const invocation = readme.split("\n").find((line) => line.startsWith("OPENAI_API_KEY=... node "));
  assert.ok(invocation, "README must retain a runnable live command");
  const args = invocation.slice("OPENAI_API_KEY=... node ".length).trim().split(/\s+/);
  const child = spawnSync(process.execPath, args, {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      OPENAI_API_KEY: "placeholder-key",
      OMEGA_FI_TRACING: "off",
      OMEGA_MODEL_RETRY: "off",
      NODE_OPTIONS: `--import tsx --import ${fileURLToPath(new URL("./startup-offline.ts", import.meta.url))}`
    },
    encoding: "utf8",
    timeout: 30_000
  });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  assert.match(child.stdout, /agent-skills startup reached the fake model transport/);
});
