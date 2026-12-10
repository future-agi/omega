// The chat setup page's "Your Claude subscription through Claude Code": `omega code-worker chat
// --provider claude-code` runs the user's own `claude`. A stand-in `claude` in a throwaway PATH records
// what it was given and prints a Claude Code JSON result, so nothing reaches Anthropic; the stand-in
// also proves the route gives Claude Code the task on stdin, in the sandbox root, without
// ANTHROPIC_API_KEY, in the permission mode the page's command names with its opt-in. The second case
// shows the error when Claude Code is not installed; the third, a Write the stand-in refuses in the
// default mode, reported as a refusal that names the opt-in (exit 1).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const CLI = join(import.meta.dirname, "../../../../packages/cli/dist/index.js");
const TASK = "Fix the failing test in tests/greet.test.mjs";

function sandbox(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "omega-docs-claude-code-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const project = join(root, "project");
  mkdirSync(bin);
  mkdirSync(project);
  return { root, bin, project, record: join(root, "record.json") };
}

const PAGE_FLAGS = ["--permission-mode", "acceptEdits", "--allow-accept-edits"];

function omega(box: ReturnType<typeof sandbox>, extra: readonly string[] = PAGE_FLAGS) {
  const run = spawnSync(process.execPath, [CLI, "code-worker", "chat", "--provider", "claude-code", "--task", TASK, "--sandbox-root", ".", ...extra], {
    cwd: box.project,
    env: {
      PATH: box.bin,
      HOME: box.root,
      OMEGA_HOME: join(box.root, ".omega"),
      OMEGA_NO_UPDATE_CHECK: "1",
      NODE_NO_WARNINGS: "1",
      FAKE_CLAUDE_RECORD: box.record,
      ANTHROPIC_API_KEY: "placeholder-metered-key"
    },
    encoding: "utf8",
    input: ""
  });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

test("the route runs the claude on PATH: print mode, JSON result, the task on stdin, in the sandbox root, without the API key", (t) => {
  const box = sandbox(t);
  const claude = join(box.bin, "claude");
  writeFileSync(claude, [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "let input = '';",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({ argv: process.argv.slice(2), stdin: input, cwd: process.cwd(), apiKey: process.env.ANTHROPIC_API_KEY ?? null }));",
    "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed greet.sh.', num_turns: 2, session_id: 'stand-in' }));",
    "});",
    ""
  ].join("\n"));
  chmodSync(claude, 0o755);

  const run = omega(box);
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /Fixed greet\.sh\./);
  const seen = JSON.parse(readFileSync(box.record, "utf8")) as { argv: string[]; stdin: string; cwd: string; apiKey: string | null };
  assert.deepEqual(seen.argv, ["-p", "--output-format", "json", "--permission-mode", "acceptEdits"]);
  assert.equal(seen.stdin, TASK);
  assert.equal(realpathSync(seen.cwd), realpathSync(box.project));
  assert.equal(seen.apiKey, null);
});

test("without Claude Code on PATH the route stops before running anything and names the API-key route", (t) => {
  const box = sandbox(t);
  const run = omega(box);
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /Claude Code \(`claude`\) was not found/);
  assert.match(run.out, /omega login claude/);
});

test("in the default mode a Write that Claude Code refuses exits 1 and names the opt-in that allows it", (t) => {
  const box = sandbox(t);
  const claude = join(box.bin, "claude");
  const denial = { tool_name: "Write", tool_use_id: "toolu_1", tool_input: { file_path: join(box.project, "greet.sh"), content: "echo hi" } };
  writeFileSync(claude, [
    `#!${process.execPath}`,
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    `  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'I need permission to write greet.sh.', permission_denials: [${JSON.stringify(denial)}] }));`,
    "});",
    ""
  ].join("\n"));
  chmodSync(claude, 0o755);

  const run = omega(box, []);
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /Claude Code refused 1 tool call under --permission-mode default/);
  assert.match(run.out, /--permission-mode acceptEdits --allow-accept-edits/);
});
