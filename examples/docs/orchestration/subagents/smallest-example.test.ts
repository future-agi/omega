// The runner writes the task to the worker's stdin, the sandbox passes only the profile's env (the
// parent's secret stays out), the result carries status and output, and the trace records the run.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from "@omega/core";
import { REVIEWER } from "./reviewer.ts";
import { main } from "./smallest-example.ts";

test("one run: stdin in, verdict out, no parent secret", async (t) => {
  process.env.PARENT_SECRET = "hunter2";
  t.after(() => delete process.env.PARENT_SECRET);
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.status, "succeeded");
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /VERDICT changes-requested/);
  assert.match(result.stdout, /style: terse/);
  assert.match(result.stdout, /parent secret visible: no/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).at(-1),
    "trace: agent.task.delegated, subagent.started, subagent.finished, agent.task.completed, agent.commitment.updated");
});

test("a sandbox built from a root alone keeps the parent's environment out; inheritEnv: true passes it", async (t) => {
  process.env.PARENT_SECRET = "hunter2";
  t.after(() => delete process.env.PARENT_SECRET);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-subagent-")));
  const profile = createShellSubagentProfile({ id: "r", name: "r", command: process.execPath, args: ["-e", REVIEWER] });
  const runner = new CommandSubagentRunner();
  const bare = await runner.run({ task: "diff", profile, sandbox: new LocalSandbox(root) });
  assert.match(bare.stdout, /parent secret visible: no/);
  const inheriting = await runner.run({ task: "diff", profile, sandbox: new LocalSandbox({ mode: "local", root, inheritEnv: true }) });
  assert.match(inheriting.stdout, /parent secret visible: yes/);
});
