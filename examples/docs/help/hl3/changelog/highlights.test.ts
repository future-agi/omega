// Runs the "try it" commands of the changelog's Highlights that no other test runs: two CLI
// commands whose help and output were fixed. The built CLI runs in a scratch directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "../../../../..");
const CLI = join(REPO, "packages/cli/dist/index.js");

function omega(cwd: string, ...args: string[]) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }
  });
  return { code: run.status, out: run.stdout };
}

test("omega init --help prints usage and writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-hl3-init-"));
  try {
    const run = omega(dir, "init", "--help");
    assert.equal(run.code, 0);
    assert.match(run.out, /^omega init \[dir\]/);
    assert.deepEqual(readdirSync(dir).filter((name) => name !== ".omega"), [], "no project files");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omega provider catalog --json prints the providers it knows", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-hl3-catalog-"));
  try {
    const run = omega(dir, "provider", "catalog", "--json");
    assert.equal(run.code, 0);
    const catalog = JSON.parse(run.out) as Array<{ id: string }>;
    const ids = catalog.map((entry) => entry.id);
    for (const id of ["anthropic", "openai"]) assert.ok(ids.includes(id), `${id} is listed`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
