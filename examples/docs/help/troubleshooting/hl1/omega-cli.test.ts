// The transcript helper runs the built CLI in a fresh home and project directory and hides what
// differs between machines: the directories, the Node.js version, ports and account ids.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { CliSession, main, shellQuote, wrapCommand } from "./omega-cli.ts";

test("a session runs the built CLI and records a transcript", async () => {
  const { transcript, runs } = await main();
  assert.equal(runs[0]?.status, 0);
  assert.match(transcript, /^\$ omega --version\n\S+/);
});

test("placeholders replace the directories, the Node.js version, loopback ports and account ids", () => {
  const cli = new CliSession();
  try {
    assert.equal(cli.normalize(`${cli.home}/.omega/config.json`), "~/.omega/config.json");
    assert.equal(cli.normalize(`${cli.project}/.omega/chat.config.json`), "./.omega/chat.config.json");
    assert.equal(cli.normalize("Node v22.13.1 is fine"), "Node v<version> is fine");
    assert.equal(cli.normalize("http://127.0.0.1:51234/v1"), "http://127.0.0.1:<port>/v1");
    assert.equal(cli.normalize('Account "acct_ollama_86982ae2" is'), 'Account "acct_ollama_<id>" is');
  } finally {
    cli.dispose();
  }
});

test("a failing command shows its exit status, and arguments are quoted as a shell needs", () => {
  const cli = new CliSession();
  try {
    cli.run(["no-such-family"]);
    assert.notEqual(cli.runs[0]?.status, 0);
    assert.match(cli.transcript, /\(exit status \d+\)$/);
    assert.equal(shellQuote("hello world"), '"hello world"');
    assert.equal(shellQuote("plain"), "plain");
  } finally {
    cli.dispose();
  }
});

test("a long command breaks before a flag, never between a flag and its value", () => {
  const words = ["omega", "run", "--spec", "agent.json", "--input", '"What is the capital of Portugal, and why?"', "--backend", "gateway"];
  assert.deepEqual(wrapCommand(words), [
    '$ omega run --spec agent.json --input "What is the capital of Portugal, and why?" \\',
    "    --backend gateway"
  ]);
  assert.deepEqual(wrapCommand(["omega", "doctor"]), ["$ omega doctor"]);
});

test("the no-network preload fails every fetch before it is sent, and says so on stderr", () => {
  const cli = new CliSession();
  try {
    const probe = "fetch('https://example.invalid/v1').then(() => console.log('sent'), (error) => console.log(error.message))";
    const run = spawnSync(process.execPath, ["-e", probe], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...cli.noNetwork() }
    });
    assert.equal(run.stdout.trim(), "fetch blocked by the transcript's no-network preload");
    assert.equal(run.stderr, "[no-network] blocked fetch https://example.invalid/v1\n");
  } finally {
    cli.dispose();
  }
});
