// `omega channels check` against the Slack stand-in run alone (`serve-slack-loopback.ts --stand-in`), with the built CLI.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const root = here("../../../../");
const cli = here("../../../../packages/cli/dist/index.js");
const config = here("./serve-slack-loopback.channels.json");

/** Starts the documented stand-alone command and returns the `export NAME=value` lines it prints. */
async function startAlone() {
  const child = spawn(process.execPath, [
    "--import", "tsx", "--import", here("../../_shared/preload.ts"), here("./serve-slack-loopback.ts"), "--stand-in"
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const exports = await new Promise<Record<string, string>>((resolve, reject) => {
    const settle = () => {
      const found = Object.fromEntries([...output.matchAll(/^export ([A-Z_]+)=(\S+)$/gm)].map(m => [m[1]!, m[2]!]));
      if (found.SLACK_SIGNING_SECRET !== undefined) resolve(found);
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; settle(); });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.once("close", code => reject(new Error(`stand-in exited ${code}: ${output}`)));
  });
  return { exports, stop: () => { child.kill("SIGTERM"); } };
}

const runCheck = (file: string, env: Record<string, string>) => spawnSync(process.execPath, [cli, "channels", "check", "--channels-config", file], {
  encoding: "utf8", env: { HOME: tmpdir(), PATH: process.env.PATH ?? "", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", ...env }
});

test("the stand-in run alone passes the channels check and names the fix for another bot id", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-loopback-check-"));
  const alone = await startAlone();
  try {
    const env = alone.exports;
    for (const name of ["NODE_OPTIONS", "OMEGA_DOCS_SLACK_LOOPBACK_ORIGIN", "SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"]) {
      assert.ok(env[name], `${name} is printed`);
    }
    const ok = runCheck(config, env);
    assert.equal(ok.stdout, "slack desk ok\n", ok.stderr);
    assert.equal(ok.status, 0);

    const other = join(dir, "other.channels.json");
    copyFileSync(config, other);
    writeFileSync(other, readFileSync(other, "utf8").replace("ULOOPBOT", "UOTHERBOT"));
    const bad = runCheck(other, env);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, [
      "slack desk failed identity_mismatch",
      "  next: auth.test for SLACK_BOT_TOKEN reported team_id TLOOPBACK and user_id ULOOPBOT; the config has teamId TLOOPBACK and botUserId UOTHERBOT. " +
        `Set botUserId to the reported id, or put the token of the right bot in SLACK_BOT_TOKEN (config ${other}); then run: omega channels check --channels-config ${other}`, ""
    ].join("\n"));
    assert.ok(!bad.stdout.includes(env.SLACK_BOT_TOKEN!), "the token is not printed");

    const wrong = runCheck(config, { ...env, SLACK_BOT_TOKEN: "xoxb-not-the-fixture-token" });
    assert.match(wrong.stdout, /^slack desk failed unauthorized\n {2}next: the platform refused the credential in SLACK_BOT_TOKEN/);
    assert.equal(wrong.status, 1);
  } finally {
    alone.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
