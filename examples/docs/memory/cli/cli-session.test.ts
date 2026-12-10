// The transcript helper: ids become stable placeholders in order of first appearance, times become
// <time>, arguments are quoted as a reader would type them, and a placeholder in a later command runs
// with the real id.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { MemoryCliSession, OMEGA_CLI, shellQuote, wrapCommand } from "./cli-session.ts";

test("the built CLI is present", () => {
  assert.ok(existsSync(OMEGA_CLI), `${OMEGA_CLI} is missing: run pnpm build first`);
});

test("normalize maps ids and times to stable placeholders", () => {
  const session = new MemoryCliSession();
  try {
    const text = [
      "memory mem_24b2dad4-f70a-42d5-93e9-3b48f280f43b stored at=2026-09-25T12:24:07.311Z",
      "link memlink_d9c7dd27-1445-40e0-9d48-3ba973d9b93c mem_24b2dad4-f70a-42d5-93e9-3b48f280f43b",
      "snapshot memv_9f5dab18 bundle memb_94ebce7c proof opr-1fdb8f2e8f6ee68c",
      "memory mem_0a619db2-5525-4cb5-ad22-142d48dbb8f5",
      "bundle memb_f51c9532ac2963f8fecaeda0585b1d8e7a2b51b6dfc774d3f0895d1d482de4e7"
    ].join("\n");
    assert.equal(
      session.normalize(text),
      [
        "memory mem_1 stored at=<time>",
        "link memlink_1 mem_1",
        "snapshot memv_1 bundle memb_1 proof opr-1",
        "memory mem_2",
        "bundle memb_2"
      ].join("\n")
    );
    assert.equal(session.real("mem_2"), "mem_0a619db2-5525-4cb5-ad22-142d48dbb8f5");
    assert.throws(() => session.real("mem_3"), /No id has been printed as mem_3/);
  } finally {
    session.dispose();
  }
});

test("arguments are quoted and long commands wrap before a flag", () => {
  assert.equal(shellQuote("acme"), "acme");
  assert.equal(shellQuote("staging smoke"), '"staging smoke"');
  assert.equal(shellQuote('{"a":1}'), `'{"a":1}'`);
  const lines = wrapCommand(["omega", "memory", "put", "--content", '"' + "x".repeat(70) + '"', "--importance", "0.5"]);
  assert.deepEqual(lines.map((line) => line.slice(0, 16)), ["$ omega memory p", '    --content "x', "    --importance"]);
  assert.ok(lines[0]!.endsWith(" \\") && lines[1]!.endsWith(" \\"));
  assert.equal(lines[2], "    --importance 0.5", "a flag keeps its value on its line");
});

test("a placeholder in a later command runs with the real id", () => {
  const session = new MemoryCliSession();
  try {
    session.run(["put", "--content", "Refunds need a ticket id.", "--importance", "0.7", "--workspace-id", "acme"]);
    const deleted = session.run(["delete", "{mem_1}"]);
    assert.equal(deleted.status, 0);
    assert.match(deleted.stdout, /^memory mem_[0-9a-f-]{36} deleted/);
    assert.match(session.transcript, /\$ omega memory delete mem_1\nmemory mem_1 deleted/);
  } finally {
    session.dispose();
  }
});
