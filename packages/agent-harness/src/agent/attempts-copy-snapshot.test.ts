import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { runAttempts, type AttemptFactory } from "./run-attempts.js";

it("starts isolated attempts from the same snapshot when the live workdir changes during setup", async () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "attempts-copy-snapshot-")));
  const workdir = join(fixture, "work");
  const tempRoot = join(fixture, "scratch");
  fs.mkdirSync(workdir);
  fs.mkdirSync(tempRoot);
  const target = join(workdir, "draft");
  const late = join(workdir, "late-reference");
  fs.writeFileSync(target, "original");
  const realCopy = fs.cpSync;
  let added = false;
  fs.cpSync = (source, destination, options) => {
    realCopy(source, destination, options);
    if (basename(String(destination)) === "pristine") {
      fs.symlinkSync(target, late);
      added = true;
    }
  };
  syncBuiltinESMExports();
  try {
    const seen: Array<{ index: number; hasLateLink: boolean }> = [];
    const fakeAgent: AttemptFactory = ({ index }) => ({ async runTask(input) {
      seen.push({ index, hasLateLink: fs.existsSync(join(input.workdir!, "late-reference")) });
      const at = Date.now();
      return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0,
        toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: at, endedAtMs: at };
    } });
    const run = await runAttempts(fakeAgent, { taskId: "snapshot", goal: "Finish", workdir }, {
      attempts: 2, budgetUsd: 1, budgetMs: 4000, graderPaths: [], tempRoot
    });
    expect(added).toBe(true);
    expect(run.attempts.attemptsRun).toBe(2);
    expect(fs.readlinkSync(late)).toBe(target);
    expect(seen.sort((a, b) => a.index - b.index)).toEqual([{ index: 0, hasLateLink: false }, { index: 1, hasLateLink: false }]);
  } finally {
    fs.cpSync = realCopy;
    syncBuiltinESMExports();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
