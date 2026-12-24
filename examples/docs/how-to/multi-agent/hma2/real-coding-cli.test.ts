// The real-CLI variation, run against a stand-in `codex` placed first on PATH: the profile passes
// `exec --sandbox workspace-write -` and the task on stdin; secretEnv passes OPENAI_API_KEY and
// nothing else from the parent; confineShell asks for OS confinement.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { codex, confined, main } from "./real-coding-cli.ts";

/**
 * A stand-in for the real CLI: records its arguments, stdin and two variables, then edits a file.
 * It lies beside this file, because a confined command on Linux has a /tmp of its own.
 */
function standIn(): string {
  const bin = realpathSync(mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), ".omega-fake-codex-")));
  const script = [
    "#!/usr/bin/env node",
    "import fs from 'node:fs';",
    "let task = '';",
    "process.stdin.on('data', (chunk) => (task += chunk));",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync('codex-call.json', JSON.stringify({",
    "    args: process.argv.slice(2), task,",
    "    key: process.env.OPENAI_API_KEY ?? null, other: process.env.OTHER_TOKEN ?? null",
    "  }));",
    "  console.log('added price.test.js');",
    "});"
  ].join("\n");
  writeFileSync(join(bin, "codex"), script);
  chmodSync(join(bin, "codex"), 0o755);
  return bin;
}

test("the profile names the CLI, its non-interactive arguments and a time limit", () => {
  assert.equal(codex.command, "codex");
  assert.deepEqual(codex.args, ["exec", "--sandbox", "workspace-write", "-"]);
  assert.equal(codex.timeoutMs, 1_200_000);
});

test("confineShell asks for OS confinement of the commands the sandbox starts", () => {
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), "omega-codex-checkout-")));
  assert.equal(confined(checkout).describeConfinement().shell.requested, "auto");
});

test("where confinement is active, the CLI may also write its state directory, ~/.codex", () => {
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), "omega-codex-checkout-")));
  const { shell } = confined(checkout).describeConfinement();
  if (shell.writeConfinement === "enforced") {
    // macOS: writes are kept to the checkout, the temp directories and ~/.codex.
    assert.ok(shell.writableRoots.some((root) => root.endsWith(`${sep}.codex`)), shell.writableRoots.join(", "));
    assert.ok(shell.writableRoots.includes(checkout));
  } else {
    // No OS mechanism here (Linux): nothing is confined, so there is no list of writable roots.
    assert.deepEqual(shell.writableRoots, []);
  }
});

test("a supervised run passes the task on stdin, the key, and none of the other variables", async (t) => {
  t.mock.method(console, "log", () => {});
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), "omega-codex-checkout-")));
  const saved = {
    PATH: process.env.PATH,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OTHER_TOKEN: process.env.OTHER_TOKEN
  };
  const bin = standIn();
  process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ""}`;
  process.env.OPENAI_API_KEY = "placeholder-key";
  process.env.OTHER_TOKEN = "must-not-leak";
  try {
    const done = await main(checkout, "Add a test for formatPrice.");
    assert.equal(done.status, "succeeded", done.result?.stderr);
    const call = JSON.parse(readFileSync(join(checkout, "codex-call.json"), "utf8"));
    assert.deepEqual(call, {
      args: ["exec", "--sandbox", "workspace-write", "-"],
      task: "Add a test for formatPrice.",
      key: "placeholder-key",
      other: null
    });
  } finally {
    rmSync(bin, { recursive: true, force: true });
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
