// Execute the literal keep-the-winner shell block without adding errexit for the reader.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const page = readFileSync(new URL("../../../../../../docs/public-docs/how-to/production/optimize-a-prompt-or-workflow.md", import.meta.url), "utf8");
const section = page.split("### Check the winner, then keep it")[1]!;
const snippet = /```bash\n([\s\S]*?)\n```/.exec(section)![1]!;

for (const exit of [0, 1]) {
  test(`literal winner recheck: eval exit ${exit} ${exit === 0 ? "copies" : "preserves"} the current spec`, () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-keep-winner-"));
    const original = '{"instructions":"current"}\n';
    const selected = '{"instructions":"candidate"}\n';
    try {
      writeFileSync(join(dir, "omega.agent.json"), original);
      writeFileSync(join(dir, "selected.agent.json"), selected);
      const run = spawnSync("/bin/bash", ["-c", `omega() { return ${exit}; }\n${snippet}`], {
        cwd: dir, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8"
      });
      assert.equal(run.status, exit, run.stderr);
      assert.equal(readFileSync(join(dir, "omega.agent.json"), "utf8"), exit === 0 ? selected : original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
