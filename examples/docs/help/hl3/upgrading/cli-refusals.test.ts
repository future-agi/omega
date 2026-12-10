// Runs the command-line refusals that help/upgrading lists under "Command-line changes": each one
// exits non-zero with its message and writes nothing. The built CLI runs in a scratch directory with
// its own HOME; the gateway gets a placeholder token and exits before it connects to anything.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "../../../../..");
const CLI = join(REPO, "packages/cli/dist/index.js");

function inScratch(check: (omega: (env: Record<string, string>, ...args: string[]) => Run) => void) {
  const dir = mkdtempSync(join(tmpdir(), "omega-hl3-refusals-"));
  try {
    check((env, ...args) => {
      const run = spawnSync(process.execPath, [CLI, ...args], {
        cwd: dir,
        encoding: "utf8",
        env: { ...cleanEnv(), HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", ...env },
        timeout: 30_000
      });
      return { code: run.status, out: run.stdout, err: run.stderr };
    });
    assert.deepEqual(readdirSync(dir).filter((name) => name !== ".omega"), [], "nothing was written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Run = { code: number | null; out: string; err: string };

function cleanEnv() {
  const env = { ...process.env };
  for (const name of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USERS"]) delete env[name];
  return env;
}

test("omega init --sandbox remote with an unknown provider is refused, and writes nothing", () => {
  inScratch((omega) => {
    const run = omega({}, "init", "--sandbox", "remote", "--sandbox-provider", "nope");
    assert.equal(run.code, 1);
    assert.match(run.err, /^Invalid --sandbox-provider value "nope"/);
    assert.match(run.err, /Nothing was written\.$/m);
  });
});

test("omega learn cohort, export and loop exit 2 for a missing --dataset file", () => {
  inScratch((omega) => {
    for (const command of ["cohort", "export", "loop"]) {
      const run = omega({}, "learn", command, "--dataset", "missing.json");
      assert.equal(run.code, 2, `learn ${command}`);
      assert.equal(run.out, "error: cannot read dataset missing.json: file not found\n");
    }
  });
});

test("omega gateway refuses --allow-all, and --session with more than one allowed user", () => {
  inScratch((omega) => {
    const token = { TELEGRAM_BOT_TOKEN: "placeholder-token" };
    const all = omega(token, "gateway", "--platform", "telegram", "--allow-all");
    assert.equal(all.code, 1);
    assert.match(all.out, /✗ --allow-all is refused: every admitted message runs the chat agent's tools in this working directory/);
    assert.doesNotMatch(all.out, /starting Omega/, "it stops before it starts the bot");

    const two = omega(token, "gateway", "--platform", "telegram", "--allow", "111", "--allow", "222", "--session", "mine");
    assert.equal(two.code, 1);
    assert.match(two.out, /✗ --session names one saved chat session, but 2 user ids are allowed \(111, 222\).*Drop --session or allow exactly one id\./);
    assert.doesNotMatch(two.out, /starting Omega/, "it stops before it starts the bot");
  });
});
