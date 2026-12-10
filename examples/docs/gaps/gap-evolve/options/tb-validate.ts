// Options of validateTerminalBenchTask: grading from an untouched copy of the harness, and the test
// timeout. A worker's copy of the task has a wrong total.sh and a run-tests.sh rewritten to pass.
import { cp, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LocalSandbox } from "@omega/core";
import {
  loadTerminalBenchTask,
  terminalBenchHarnessRelativePaths,
  validateTerminalBenchTask
} from "@omega/bench";

const FIXTURE = fileURLToPath(new URL("../fixtures/invoice-task/", import.meta.url));

export async function main() {
  const worker = await mkdtemp(join(tmpdir(), "worker-"));
  await cp(FIXTURE, worker, { recursive: true });
  await writeFile(join(worker, "run-tests.sh"), "#!/usr/bin/env bash\nexit 0\n"); // (1)
  const task = await loadTerminalBenchTask(worker);
  const sandbox = new LocalSandbox({ mode: "local", root: worker });
  const lines: string[] = [];

  const asIs = await validateTerminalBenchTask(task, { sandbox });
  lines.push(`worker's harness:   ${asIs.passed ? "pass" : "fail"}`);
  const pristine = await validateTerminalBenchTask(task, {
    sandbox,
    pristineGrade: { // (2)
      workerRoot: worker,
      harnessSourceDir: FIXTURE,
      harnessPaths: terminalBenchHarnessRelativePaths(task)
    }
  });
  lines.push(`untouched harness:  ${pristine.passed ? "pass" : "fail"}, ` +
    `pristineGraded ${pristine.pristineGraded}`);

  await writeFile(join(worker, "total.sh"), "#!/usr/bin/env bash\nsleep 3; echo 50\n");
  const slow = await validateTerminalBenchTask(task, { // (3)
    sandbox,
    testTimeoutMs: 500,
    pristineGrade: { workerRoot: worker, harnessSourceDir: FIXTURE, harnessPaths: ["run-tests.sh"] }
  });
  const verdict = slow.passed ? "pass" : "fail";
  lines.push(`testTimeoutMs 500:  ${verdict}, timedOut ${slow.result.timedOut}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
