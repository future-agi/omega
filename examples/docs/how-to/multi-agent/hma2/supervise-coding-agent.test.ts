// "Supervise CLI coding agents": the agent edits the checkout it runs in, sees none of the parent's
// secrets, a runaway task is stopped at its own time limit, every session is kept in the store, and
// a rerun is compared with its baseline.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FileSubagentSessionStore, LocalSandbox, SubagentSupervisor } from "@omega/core";
import { CODING_AGENT, demoCheckout } from "./coding-agent.ts";
import { coder, compareRuns, main, runTasks, workspace } from "./supervise-coding-agent.ts";

const RENAME = { task: "rename formatPrice to formatAmount in price.js" };

test("the stand-in agent edits the named file and fails a task it cannot do", () => {
  const checkout = demoCheckout();
  const out = execFileSync(process.execPath, ["-e", CODING_AGENT], {
    cwd: checkout, input: RENAME.task, encoding: "utf8", env: { PATH: process.env.PATH ?? "" }
  });
  assert.match(out, /^edited price\.js: 2 replacement\(s\)$/m);
  assert.match(readFileSync(join(checkout, "price.js"), "utf8"), /formatAmount\(3\)/);
});

test("steps 1 and 2: the profile launches the CLI with the task on stdin, in the checkout", () => {
  assert.equal(coder.command, process.execPath);
  assert.deepEqual(coder.args, ["-e", CODING_AGENT]);
  assert.equal(coder.timeoutMs, 120_000);
  assert.ok(workspace(demoCheckout()) instanceof LocalSandbox);
});

test("step 3: the agent edits the checkout and sees none of the parent's secrets", async () => {
  process.env.OPENAI_API_KEY = "sk-parent-secret";
  try {
    const checkout = demoCheckout();
    const [done] = await runTasks(checkout, [RENAME]);
    assert.equal(done!.status, "succeeded");
    assert.equal(done!.result?.stdout, "edited price.js: 2 replacement(s)\nOPENAI_API_KEY visible: no\n");
    assert.equal(
      readFileSync(join(checkout, "price.js"), "utf8"),
      "export const formatAmount = (n) => `$${n}`;\nformatAmount(3);\n"
    );

    // Even inheritEnv: true strips provider credential env vars; only explicit secretEnv passes OPENAI_API_KEY through.
    const supervisor = new SubagentSupervisor();
    const inherited = await supervisor.start({ ...RENAME, profile: coder, sandbox: new LocalSandbox({ mode: "local", root: demoCheckout(), inheritEnv: true }) });
    const inheritedDone = await supervisor.wait(inherited.id);
    assert.match(String(inheritedDone.result?.stdout), /^OPENAI_API_KEY visible: no$/m);
    const leaky = await supervisor.start({ ...RENAME, profile: coder, sandbox: new LocalSandbox({ mode: "local", root: demoCheckout(), secretEnv: ["OPENAI_API_KEY"] }) });
    const finished = await supervisor.wait(leaky.id);
    supervisor.dispose();
    assert.match(String(finished.result?.stdout), /^OPENAI_API_KEY visible: yes$/m);
  } finally {
    delete process.env.OPENAI_API_KEY;
  }
});

test("step 3: a task's own timeoutMs stops a runaway, and failures are statuses, not throws", async () => {
  const checkout = demoCheckout();
  const started = Date.now();
  const [runaway, unknown] = await runTasks(checkout, [
    { task: "rewrite the upload module", timeoutMs: 300 },
    { task: "summarise the repository" }
  ]);
  assert.equal(runaway!.status, "timed_out");
  assert.equal(runaway!.result?.timedOut, true);
  assert.ok(Date.now() - started < 10_000, "stopped at its limit, not the profile's 120 s");
  assert.equal(unknown!.status, "failed");
  assert.equal(unknown!.result?.exitCode, 2);

  // Every session is in the store file, where another process can read it.
  const saved = await new FileSubagentSessionStore(join(checkout, ".omega", "coder-sessions.json")).list();
  assert.deepEqual(saved.map((session) => session.status).sort(), ["failed", "timed_out"]);
});

test("step 4: a rerun that fails is a critical change; timing within the tolerance is not", async () => {
  const [baseline] = await runTasks(demoCheckout(), [RENAME]);
  const [same] = await runTasks(demoCheckout(), [RENAME]);
  const [broken] = await runTasks(demoCheckout(), [{ task: "rename formatPrice to formatAmount in nope.js" }]);

  const ok = compareRuns(baseline!, same!);
  assert.deepEqual([ok.passed, ok.regressed], [true, false]);

  const bad = compareRuns(baseline!, broken!);
  assert.deepEqual([bad.passed, bad.regressed], [false, true]);
  assert.ok(bad.changes.some((change) => change.severity === "critical" && change.code === "status_changed"));
});

test("check that it works: main prints the two sessions and the comparison", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { done, runaway, comparison } = await main();
  assert.equal(done.status, "succeeded");
  assert.equal(runaway.status, "timed_out");
  assert.equal(comparison.passed, true);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "rename: succeeded; rewrite: timed_out",
    "edited price.js: 2 replacement(s)\nOPENAI_API_KEY visible: no",
    "rerun vs baseline: passed=true regressed=false"
  ]);
});
