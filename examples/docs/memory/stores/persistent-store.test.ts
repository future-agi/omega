// Two separate node processes: the first writes, the second (a restart) reads the record back, and
// `omega memory list --store` shows the same file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./persistent-store.ts", import.meta.url));
const repo = fileURLToPath(new URL("../../../../", import.meta.url));

test("the file survives the process that wrote it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-persist-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (mode: string) =>
    spawnSync(process.execPath, ["--import", "tsx", script, mode, join(dir, "memory.json")], { cwd: repo, encoding: "utf8" });

  const write = run("write");
  assert.equal(write.status, 0, write.stderr);
  assert.match(write.stdout, /^wrote mem_[0-9a-f-]{36} to /);
  assert.ok(existsSync(join(dir, "memory.json")), "the file stays after the process exits");

  const read = run("read");
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stdout, /^1 record\(s\) in /);
  assert.match(read.stdout, /Invoices above 50,000 USD need a second signature\./);

  const cli = spawnSync(process.execPath, [join(repo, "packages/cli/dist/index.js"), "memory", "list", "--store", join(dir, "memory.json")], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Invoices above 50,000 USD need a second signature\./);
});
