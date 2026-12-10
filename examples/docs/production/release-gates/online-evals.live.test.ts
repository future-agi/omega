// Release gates, live: the online-evals transcript, with the production run answered by a real model
// (`omega run --backend vertex`, Gemini 3.5 Flash) instead of the echo model. The release's online eval
// window then judges that real run.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/production/release-gates/online-evals.live.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { networkGuardInstalled } from "@omega/core/testing";
import { SPEC } from "./online-evals.ts";

const creds = process.env.OMEGA_VERTEX_CREDS ?? "";
const skip =
  process.env.OMEGA_DOCS_LIVE !== "1"
    ? "set OMEGA_DOCS_LIVE=1 to run against a real model"
    : creds === ""
      ? "set OMEGA_VERTEX_CREDS to a service-account key file"
      : networkGuardInstalled()
        ? "the snippet runner blocks the network; run this file with node --import tsx --test"
        : undefined;

test("a real-model run is judged by the release's online eval window", { skip }, () => {
  const CLI = join(process.cwd(), "packages/cli/dist/index.js");
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-online-live-"));
  const home = mkdtempSync(join(tmpdir(), "omega-docs-online-live-home-"));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1", OMEGA_VERTEX_CREDS: creds };
  const omega = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", timeout: 180_000 });
  try {
    copyFileSync(SPEC, join(dir, "omega.agent.json"));
    const created = omega(["release", "create", "--spec", "omega.agent.json", "--json"]);
    assert.equal(created.status, 0, created.stderr);
    const id = (JSON.parse(created.stdout) as { release: { id: string } }).release.id;
    const run = omega(["run", "--spec", "omega.agent.json", "--input", "Ticket: login fails with 500 on the billing page", "--durable", "--run-store", ".omega/runs.json", "--backend", "vertex"]);
    process.stdout.write(`$ omega run --spec omega.agent.json --input "Ticket: login fails with 500 on the billing page" --durable --run-store .omega/runs.json --backend vertex\n${run.stdout.trim()}\n`);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stdout, /^Echo:/m);
    assert.match(run.stdout, /500/);
    const window = omega(["release", "online-evals", id, "--run-store", ".omega/runs.json", "--include-unpinned"]);
    process.stdout.write(`$ omega release online-evals <release id> --run-store .omega/runs.json --include-unpinned\n${window.stdout.trim()}\n(exit ${window.status})\n`);
    assert.equal(window.status, 0, window.stderr);
    assert.match(window.stdout, /Observations: 1\/1 passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
