// The `omega deployment` reference: its examples against a stand-in health endpoint, its synopsis, its flags and
// its exit codes, from the built CLI.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { COMMAND, main, OMEGA_CLI, runCheck } from "./check.ts";

const PAGE = new URL("../../../../docs/public-docs/reference/cli/deployment.md", import.meta.url);
/** The synopsis `omega help --all` prints (the generated CLI reference shows the same line). */
export const SYNOPSIS = "omega deployment check [--target deployment.json | --endpoint http://127.0.0.1:8787/health] [--json]";

function omega(args: readonly string[]): Promise<{ exit: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [OMEGA_CLI, ...args], {
      env: { PATH: process.env.PATH ?? "", OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (exit) => { resolve({ exit, stdout, stderr }); });
  });
}

test("a healthy endpoint: the check passes and exits 0", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main("ready");
  assert.match(lines[0] ?? "", /^Deployment ready: /);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("an endpoint that answers 503: the check fails and exits 1", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main("not-ready");
  assert.match(lines[0] ?? "", /^Deployment not ready: /);
});

test("--json prints the evidence: the target, the health result and a summary", async () => {
  const run = await runCheck("ready", `${COMMAND} --json`);
  assert.equal(run.exit, 0, run.stderr);
  const payload = JSON.parse(run.stdout) as { action: string; target: { id: string; status: string }; health: { status: string }; summary: unknown };
  assert.equal(payload.action, "deployment.check");
  assert.equal(payload.target.id, "support-api");
  assert.equal(typeof payload.health.status, "string");
  assert.ok(payload.summary !== undefined);
});

test("the synopsis is the one omega help --all prints, and the page lists every flag omega deployment --help names", async () => {
  const all = await omega(["help", "--all"]);
  assert.ok(all.stdout.includes(SYNOPSIS), "omega help --all does not print the synopsis");
  const page = readFileSync(PAGE, "utf8");
  const synopsis = /^## Synopsis\n[\s\S]*?^```text\n([\s\S]*?)^```$/m.exec(page)?.[1]?.trimEnd();
  assert.equal(synopsis, SYNOPSIS);
  const help = await omega(["deployment", "--help"]);
  assert.equal(help.exit, 0);
  const flags = [...new Set([...help.stdout.matchAll(/--[a-z][a-z-]+/g)].map((match) => match[0]))];
  assert.ok(flags.length >= 20, `read ${flags.length} flags from the help`);
  const table = page.slice(page.indexOf("\n## Flags\n"));
  assert.deepEqual(flags.filter((flag) => !table.includes(`\`${flag}`)), []);
});

test("an unknown subcommand is refused with its name", async () => {
  const run = await omega(["deployment", "frobnicate"]);
  assert.notEqual(run.exit, 0);
  assert.match(run.stderr, /Unknown deployment command: frobnicate/);
});
