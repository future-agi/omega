// A paused tool step resumes in a fresh node process whose app registers the tool.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const example = "examples/docs/orchestration/workflows/tool-interrupt.ts";
const node = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", example, ...args], {
    encoding: "utf8",
    cwd: new URL("../../../../", import.meta.url).pathname
  });

test("a second process resumes the paused tool step from a saved checkpoint file", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-interrupt-"));
  try {
    const file = join(dir, "checkpoint.json");
    const paused = node("pause", file);
    assert.equal(paused.status, 0, paused.stderr);
    assert.ok(existsSync(file), "the pause process saved no checkpoint file");
    const saved = JSON.parse(readFileSync(file, "utf8")) as { resumeKey: string };
    assert.equal(saved.resumeKey, "refund:interrupt:0");

    const resumed = node("resume", file);
    assert.equal(resumed.status, 0, resumed.stderr);
    const result = JSON.parse(resumed.stdout.trim().split("\n").at(-1)!) as { status: string; output: unknown; refunds: string[] };
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.output, { refunded: true, order: "A-1042", amount: 40 });
    assert.deepEqual(result.refunds, ["A-1042"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
