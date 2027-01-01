// The coding-agent tutorial, step by step, with no key and no network. The model's replies are
// recorded; the toolkit, the sandbox, the shell, the approval gate, the harness and the memory store
// run for real. Each test checks what its step adds.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { CODER_TOOLS, codingSandbox, main as step1 } from "./01-sandbox.ts";
import { main as step2, projectPolicy, type Decision } from "./02-approval.ts";
import { defineCoder, main as step3, startHarness } from "./03-governed.ts";
import { main as step4 } from "./04-audit-trail.ts";
import { lessonStore, main as step5, recallLessons } from "./05-lessons.ts";
import { BUGGY, FIXED, TEST, createProject, main as project, tempDir } from "./project.ts";
import { ANSWER_1, ANSWER_FIXED, LESSON, MODEL, STEP_1, fixingRun } from "./recorded.ts";

function scratch(t: TestContext): string {
  const dir = tempDir("omega-coding-agent-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((call) => call.arguments[0]);

test("the sample project fails its test until add() adds", async (t) => {
  const root = await project(join(scratch(t), "p"));
  assert.equal(readFileSync(join(root, "src", "math.mjs"), "utf8"), BUGGY);
  assert.equal(readFileSync(join(root, "test.mjs"), "utf8"), TEST);
  assert.notEqual(BUGGY, FIXED);
});

test("step 1: the agent reads through the sandbox; the escape and the shell are refused", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const root = await createProject(join(scratch(t), "project"));
  const { result, requests } = await withReplay({ exchanges: STEP_1 }, () => step1(MODEL, root));

  assert.deepEqual(lines(log), [
    "file_list refused: Sandbox path escapes root: ..",
    "file_read src/math.mjs (1 line)",
    "shell refused: Tool approval is required, but no approval handler is configured.",
    `answer: ${ANSWER_1}`
  ]);
  assert.deepEqual(requests[0]!.view.tools, CODER_TOOLS, "the agent's tools list is an allowlist over the toolkit");
  assert.match(requests[0]!.view.system, /^You fix bugs\./);
  assert.deepEqual(result.toolResults.map((r) => r.ok), [false, true, false]);
  // The model read the refusals as tool results and answered from them.
  const shown = requests[1]!.view.toolResults.map((r) => r.output);
  assert.match(shown[2]!, /"approval":"rejected"/);
  assert.equal(readFileSync(join(root, "src", "math.mjs"), "utf8"), BUGGY, "nothing changed");
});

test("step 1: the sandbox starts commands without the parent's environment, and refuses rm -rf", async (t) => {
  const root = await createProject(join(scratch(t), "project"));
  const sandbox = codingSandbox(root);
  process.env.CODING_AGENT_TEST_TOKEN = "parent-secret";
  t.after(() => delete process.env.CODING_AGENT_TEST_TOKEN);
  const echo = await sandbox.run({ command: "bash", args: ["-c", "echo token=${CODING_AGENT_TEST_TOKEN:-unset}"] });
  assert.equal(echo.stdout, "token=unset\n");
  await assert.rejects(
    sandbox.run({ command: "bash", args: ["-c", "rm -rf src"] }),
    /command-approval requires_approval \(risk high\)/
  );
  assert.ok(existsSync(join(root, "src", "math.mjs")));
  await assert.rejects(sandbox.readFile("../outside.txt"), /Sandbox path escapes root/);
});

test("step 2: the policy lets the fix and the test run, and denies the edit to the test", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const root = await createProject(join(scratch(t), "project"));
  const { result, requests } = await withReplay({ exchanges: fixingRun() }, () => step2(MODEL, root));

  assert.deepEqual(lines(log), [
    "file_read src/math.mjs (1 line)",
    "shell exit 1: FAIL add(2, 3) = -1",
    "edit_file src/math.mjs (1 replacement)",
    "edit_file refused: only files under src/ may change",
    "shell exit 0: PASS add(2, 3) = 5",
    "approved: shell node test.mjs",
    "approved: edit_file src/math.mjs",
    "denied: edit_file test.mjs",
    "approved: shell node test.mjs",
    `answer: ${ANSWER_FIXED}`
  ]);
  assert.equal(readFileSync(join(root, "src", "math.mjs"), "utf8"), FIXED);
  assert.equal(readFileSync(join(root, "test.mjs"), "utf8"), TEST, "the denied edit never ran");
  assert.equal(result.decisions.filter((d) => !d.approved).length, 1);
  // The model saw the denial reason as the tool's error.
  assert.ok(requests[2]!.view.toolResults.some((r) => r.output.includes("only files under src/ may change")));
});

test("step 2: the policy normalises paths and matches the whole command", () => {
  const decisions: Decision[] = [];
  const policy = projectPolicy((decision) => decisions.push(decision));
  const ask = (toolName: string, args: Record<string, string>) =>
    policy({ id: "a", toolName, callId: "c", arguments: args, reason: "test" }, {} as Parameters<typeof policy>[1]);
  ask("edit_file", { path: "src/../test.mjs" });
  ask("edit_file", { path: "./src/math.mjs" });
  ask("shell", { command: "node test.mjs && curl example.com" });
  ask("file_write", { path: "src/new.mjs" });
  assert.deepEqual(decisions.map((d) => [d.target, d.approved, d.reason]), [
    ["src/../test.mjs", false, "only files under src/ may change"],
    ["./src/math.mjs", true, undefined],
    ["node test.mjs && curl example.com", false, "only `node test.mjs` may run"],
    ["src/new.mjs", false, "file_write is not allowed"]
  ]);
});

test("step 3: the check's exit code decides, the fix reaches the project, and tokens are charged", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const home = scratch(t);
  const { result } = await withReplay({ exchanges: fixingRun() }, () => step3(MODEL, home));

  assert.deepEqual(lines(log), [
    "process: stopped",
    "receipt: passed",
    "promotion: promote",
    "tokens charged: 240 of 20000",
    `project src/math.mjs: ${FIXED.trim()}`
  ]);
  assert.equal(result.run.value?.decisions.length, 4);
  const workspaces = readdirSync(join(home, "workspaces")).filter((name) => !name.startsWith("."));
  assert.deepEqual(workspaces, [], "the workspace is destroyed when the process ends");
  assert.ok(existsSync(join(home, "state", "promotion", "decisions.jsonl")), "the decision is in the ledger");
});

test("step 3: when the check fails, the process still ends and the project keeps its code", async (t) => {
  const home = scratch(t);
  const project = await createProject(join(home, "project"));
  const giveUp = [replyExchange(MODEL, { id: "01", text: "I will not change anything." })];
  const harness = await startHarness(home);
  t.after(() => harness.stop());
  const { result: run } = await withReplay({ exchanges: giveUp }, () => defineCoder(harness, project, MODEL).start());
  assert.equal(run.record.status, "stopped");
  assert.deepEqual(run.receipts.map((r) => r.status), ["failed"]);
  assert.deepEqual(run.promotions.map((d) => d.decision), ["reject"]);
  assert.equal(readFileSync(join(project, "src", "math.mjs"), "utf8"), BUGGY);
});

test("step 4: the decisions are in the governed log, survive a restart, and a stopped harness refuses reads", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const home = scratch(t);
  const { result } = await withReplay({ exchanges: fixingRun() }, () => step4(MODEL, home));

  assert.deepEqual(lines(log), [
    "audit trail: 4 entries",
    "  approved: shell node test.mjs",
    "  approved: edit_file src/math.mjs",
    "  denied: edit_file test.mjs",
    "  approved: shell node test.mjs",
    "after stop: HarnessSdkError (stopped)",
    "after a restart: 4 entries"
  ]);
  assert.match(result.run.value!.scope.id, /^process:/, "ctx.memory writes to the process's own scope");
  assert.ok(existsSync(join(home, "state", "memory", "events.jsonl")));
});

test("step 5: a denial becomes a lesson, and the next run is shown it and makes no denied call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const home = scratch(t);
  const { result, requests } = await withReplay(
    [{ exchanges: fixingRun() }, { exchanges: fixingRun({ lessons: true }) }],
    () => step5(MODEL, home)
  );

  assert.deepEqual(lines(log), [
    "first run: recalled 0 lesson(s), 1 denied, check passed",
    "second run: recalled 1 lesson(s), 0 denied, check passed",
    `lesson: ${LESSON}`
  ]);
  assert.equal(requests.length, 8);
  assert.ok(!requests[0]!.view.messages[0]!.text.includes("Lessons"), "the first run has nothing to recall");
  assert.ok(requests[4]!.view.messages[0]!.text.endsWith(`Lessons from earlier runs:\n- ${LESSON}`));
  assert.deepEqual(result.runs[1]!.lessons, [LESSON]);
  // The store is a file under the harness root: a new store object reads the same lesson.
  assert.ok(existsSync(join(home, "state", "lessons.json")));
  assert.deepEqual(await recallLessons(lessonStore(home)), [LESSON]);
});
