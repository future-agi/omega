// Exercise the literal shell setup, rather than precreating its redirection directory in the fixture.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

for (const [page, heading, receipt] of [
  ["release-gates", "Smallest working example", "eval.json"],
  ["release-gates", "The whole gate", "framework-check.json"],
  ["evals", "Release gates", "eval.json"]
]) {
  test(`${page}: ${heading} creates its own receipt directory in a fresh project`, () => {
    const text = readFileSync(new URL(`../../../../docs/public-docs/production/${page}.md`, import.meta.url), "utf8");
    const section = text.split(`## ${heading}\n`)[1]!;
    const block = /```bash\n([\s\S]*?)\n```/.exec(section)![1]!.replaceAll("<release-id>", "fixture-release");
    const dir = mkdtempSync(join(tmpdir(), "omega-gate-directory-"));
    try {
      assert.equal(existsSync(join(dir, ".omega")), false);
      // This fixture supplies only CLI stdout; directory creation must come from the page.
      const run = spawnSync("/bin/bash", ["-c", `omega() { printf '%s\\n' '{"fixture":true}'; }\n${block}`], {
        cwd: dir, env: { PATH: "/usr/bin:/bin", HEALTH_URL: "http://127.0.0.1:1/health" }, encoding: "utf8"
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stderr, "");
      assert.deepEqual(JSON.parse(readFileSync(join(dir, ".omega/gate", receipt!), "utf8")), { fixture: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
