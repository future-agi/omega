// chat/sandbox-and-safety "Let the agent read a protected file": with the page's setting in the person's own
// config.json, the agent reads the two files it lists, `.env` at the root stays closed, and nothing is changed.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanEnv, omega, records, sandbox, turns } from "./chat-cli.ts";
import { gatewayEnv, startScriptedModel } from "./scripted-model.ts";

const SETTING = fileURLToPath(new URL("./allowed-reads.json", import.meta.url));
const FILES = { ".env": "A=root\n", ".env.local": "A=local\n", "packages/api/.env": "A=api\n" };

test("the files the setting lists can be read, and no other protected file", async () => {
  const box = sandbox({ files: FILES });
  const model = await startScriptedModel({
    "Read the settings": [
      { tool: "file_read", args: { path: ".env.local" } },
      { tool: "file_read", args: { path: "packages/api/.env" } },
      { tool: "file_read", args: { path: ".env" } },
      { tool: "file_write", args: { path: ".env.local", content: "A=changed\n" } },
      { text: "Read two of the three files." },
    ],
  });
  try {
    mkdirSync(join(box.home, ".omega"));
    copyFileSync(SETTING, join(box.home, ".omega", "config.json"));
    const run = await omega(
      ["chat", "--backend", "gateway", "--json", "--trust-directory", "trusted"],
      {
        cwd: box.project,
        env: cleanEnv(box.home, gatewayEnv(model)),
        input: "/mode auto-edit\nRead the settings\n",
      },
    );
    assert.equal(run.status, 0, run.stderr);
    const [turn] = turns(records(run.stdout));
    const results = turn!.toolResults as { name: string; ok: boolean; error?: string }[];
    assert.deepEqual(
      results.map((result) => [result.name, result.ok]),
      [
        ["file_read", true],
        ["file_read", true],
        ["file_read", false],
        ["file_write", false],
      ],
      JSON.stringify(results),
    );
    assert.match(results[2]!.error ?? "", /forbids read of protected path: \.env\./);
    assert.match(results[3]!.error ?? "", /forbids write of protected path: \.env\.local/);
    assert.equal(readFileSync(join(box.project, ".env.local"), "utf8"), FILES[".env.local"]);
  } finally {
    await model.close();
    box.dispose();
  }
});
