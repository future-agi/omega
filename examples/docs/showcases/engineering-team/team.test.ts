// Showcase "An engineering team of agents": what the page claims, checked keyless. The scripted
// model stands in for the planner, the engineers and the docs writers; the verified task tree, the
// elastic crew, the sandboxes, the approval gate, the CI runner, the ledgers, the verified memory
// and the promotion ledger are the real runtime.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPromotionLedger, decideFanOut } from "@omega/core";
import { lastUserText, type RecordedRequest } from "@omega/core/testing";
import { MODEL_KEY_ENV, MODELS } from "../../_shared/models.ts";
// scripted.ts is imported first: it removes OMEGA_LIVE_MODEL before team.ts reads it.
import { CODE, PLAN, answer, main as scriptedMain, withScriptedModel } from "./scripted.ts";
import { main as crashAndResume, verifiedOnDisk } from "./crash-and-resume.ts";
import { checksFor, main as ciMain, parseTap, runCi, summarize } from "./ci.ts";
import { approvals, main as membersMain, workspaceSandbox } from "./members.ts";
import { KEY_ENV, main as liveMain, providerFor } from "./live.ts";
import { PLANNER_INSTRUCTIONS, REQUEST, main, runTeam, type Team } from "./team.ts";
import { MAINTAINED, createRepo, main as repoMain, tempDir } from "./repo.ts";
import { main as traceMain, readTrace, report } from "./trace.ts";

/** The output the page shows under "The run". */
export const PAGE_OUTPUT = [
  "run 1: killed by SIGKILL with 3 of 4 subtasks verified on disk; reading-time was waiting on its model",
  "run 2: resumed from what run 1 left on disk: the plan, the verified work, the promotion ledger and the trace",
  "plan: 4 subtasks; fan-out children=4/4 concurrency=4 parallel=true",
  "  slugify       engineer   src/slugify.js",
  "  truncate      engineer   src/truncate.js",
  "  reading-time  engineer   src/reading-time.js",
  "  docs          docs-crew  docs",
  "  run 2  kept the plan in plan.json",
  "slugify",
  '  run 1  approval denied: shell "npm install slugify"',
  "          only node test/slugify.test.js may run; installing packages needs a maintainer",
  "  run 1  ci test/slugify.test.js 3/3 -> pass",
  "  run 2  recalled; ci re-ran test/slugify.test.js 3/3 -> pass",
  "truncate",
  "  run 1  ci test/truncate.test.js 1/3 -> fail",
  '          keeps the result within max, ellipsis included: "Agents that …" has 13 characters',
  "          cuts at a word boundary: expected 'Agents that…', got 'Agents that …'",
  "  run 1  ci test/truncate.test.js 3/3 -> pass",
  "  run 2  recalled; ci re-ran test/truncate.test.js 3/3 -> pass",
  "reading-time",
  "  run 2  ci test/reading-time.test.js 2/2 -> pass",
  "docs",
  "  run 1  crew round 1: slugify, truncate, reading-time",
  "  run 1  crew check scripts/check-docs.js 2/3",
  "          docs/truncate.md has no ## Example section",
  "  run 1  crew round 2: truncate",
  "  run 1  crew check scripts/check-docs.js 3/3",
  "  run 1  ci scripts/check-docs.js 3/3 -> pass",
  "  run 2  recalled; ci re-ran scripts/check-docs.js 3/3 -> pass",
  "feature",
  "  run 2  merged 4 patches",
  "  run 2  ci 5 checks 12/12 -> pass",
  "  run 2  feature verified: true",
  "spend by ledger, all runs (placeholder rates):",
  "  budget:planner         1 call  $0.000450",
  "  budget:slugify        3 calls  $0.001350",
  "  budget:truncate       4 calls  $0.001800",
  "  budget:reading-time   2 calls  $0.000900",
  "  budget:docs           8 calls  $0.003600",
  "  the whole tree       18 calls  $0.008100",
  "promotion ledger: 9 decisions (8 promote, 1 reject); hash chain valid"
];

/** Who sent a request, read from its system prompt. */
function sender(request: RecordedRequest): string {
  const { system } = request.view;
  if (system.startsWith(PLANNER_INSTRUCTIONS)) return "planner";
  const page = /You write docs\/([\w-]+)\.md/.exec(system)?.[1];
  if (page !== undefined) return `docs writer ${page}`;
  return `engineer ${/You may change only: src\/([\w-]+)\.js/.exec(system)?.[1]}`;
}

async function inTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = tempDir("omega-engineering-team-test-");
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the page's run: run 1 is killed with three subtasks verified, run 2 finishes the feature", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await crashAndResume();
  assert.equal(run.crash.signal, "SIGKILL");
  assert.equal(run.onDisk, 3);
  assert.equal(run.result.verified, true);
  // Run 2 kept run 1's plan and built only reading-time. Recalled work made no model call.
  assert.deepEqual(run.requests.map(sender), ["engineer reading-time", "engineer reading-time"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), PAGE_OUTPUT);
  assert.equal(existsSync(run.dir), false, "the run's directory is removed");
});

test("one run: a parallel plan, a refused install, a retry with CI's evidence, a crew that re-forks one writer", async () => {
  await inTempDir(async (dir) => {
    const { result, requests } = await withScriptedModel(() => runTeam({ dir }));
    assert.equal(result.result.verified, true);
    assert.deepEqual(result.result.nodes.map((node) => node.status), Array(5).fill("verified"));

    // The planner saw the request, the repository's files and the code that calls the helpers.
    const plan = requests.filter((request) => sender(request) === "planner");
    assert.equal(plan.length, 1);
    assert.ok(lastUserText(plan[0]!.view).startsWith(REQUEST));
    assert.match(lastUserText(plan[0]!.view), /Repository files:[\s\S]*test\/truncate\.test\.js/);
    const trace = readTrace(join(dir, "trace.jsonl"));
    assert.equal(trace.find((entry) => entry.kind === "fanout")?.text,
      "children=4/4 concurrency=4 parallel=true");

    // The install was refused before it ran, and the engineer read why.
    const slugify = requests.filter((request) => sender(request) === "engineer slugify");
    assert.equal(slugify.length, 3);
    assert.equal(slugify[1]!.view.toolResults[0]!.output, JSON.stringify({ approval: "rejected",
      reason: "only node test/slugify.test.js may run; installing packages needs a maintainer" }));
    assert.match(slugify[0]!.view.system, /Check your work with: node test\/slugify\.test\.js\./);
    assert.equal(existsSync(join(dir, "work", "1", "slugify", "node_modules")), false);

    // The retry carried the CI runner's evidence, not a vague "try again".
    const truncate = requests.filter((request) => sender(request) === "engineer truncate");
    assert.equal(truncate.length, 4);
    assert.equal(lastUserText(truncate[2]!.view), [
      PLAN.subtasks[1]!.goal,
      "",
      "Your last attempt was rejected by CI: test/truncate.test.js 1/3",
      'keeps the result within max, ellipsis included: "Agents that …" has 13 characters',
      "cuts at a word boundary: expected 'Agents that…', got 'Agents that …'"
    ].join("\n"));

    // The crew forked one writer per page, then only the writer whose page failed the docs check.
    const writers = requests.filter((request) => sender(request).startsWith("docs writer") &&
      request.view.toolResults.length === 0);
    assert.deepEqual(writers.map(sender).sort(), ["docs writer reading-time", "docs writer slugify",
      "docs writer truncate", "docs writer truncate"]);
    assert.match(lastUserText(writers.find((w) => /docs check failed/.test(lastUserText(w.view)))!.view),
      /docs\/truncate\.md has no ## Example section/);

    // Every check left a decision in a hash-chained ledger: the failed truncate attempt included.
    const ledger = createPromotionLedger(() => new Date().toISOString(), {
      filePath: join(dir, "promotions.jsonl")
    });
    const decisions = ledger.list().map(({ decision }) => `${decision.subject.id} ${decision.decision}`);
    assert.deepEqual(decisions.sort(), ["docs promote", "feature promote", "reading-time promote",
      "slugify promote", "truncate promote", "truncate reject"]);
    assert.equal(ledger.verifyChain().valid, true);

    // The feature's patch is the four subtasks' files, and nothing of the maintainers'.
    assert.deepEqual(Object.keys((result.result.root.output as { files: object }).files).sort(), [
      "docs/reading-time.md", "docs/slugify.md", "docs/truncate.md",
      "src/reading-time.js", "src/slugify.js", "src/truncate.js"
    ]);
    assert.equal(requests.length, 18);
  });
});

test("the maintainers' tests stay theirs: the sandbox refuses the write and CI ignores the patch", async () => {
  await inTempDir(async (dir) => {
    const base = createRepo(join(dir, "base"));
    await assert.rejects(workspaceSandbox(base).writeFile("test/truncate.test.js", "// weaker"),
      /read-only path: test/);
    const weakened = { "src/truncate.js": CODE["truncate-first-try"]!,
      "test/truncate.test.js": 'import { test } from "node:test";\ntest("passes", () => {});\n' };
    const ci = await runCi(base, { files: weakened }, ["src/truncate.js", "test"]);
    assert.equal(ci.passed, false);
    assert.deepEqual(ci.ignored, ["test/truncate.test.js"]);
    assert.equal(summarize(ci).split("\n").at(-1),
      "ignored test/truncate.test.js: not this subtask's to change");
    assert.deepEqual(MAINTAINED, ["test", "scripts"]);

    // The approval policy refuses a write outside the subtask, before the sandbox is asked.
    const refused: string[] = [];
    const team = { log: (entry: { text: string }) => refused.push(entry.text) } as unknown as Team;
    const approve = approvals(team, "slugify", ["src/slugify.js"]);
    const ask = (toolName: string, args: Record<string, string>) =>
      approve({ id: "a", toolName, callId: "c", arguments: args, reason: "risk" }, {} as never);
    assert.deepEqual(ask("file_write", { path: "src/slugify.js" }),
      { approved: true, reviewerId: "team-policy" });
    for (const path of ["test/slugify.test.js", "src/slugify.js/../truncate.js"]) {
      assert.deepEqual(ask("file_write", { path }),
        { approved: false, reason: "only src/slugify.js may change", reviewerId: "team-policy" });
    }
    assert.deepEqual(refused, ['approval denied: file_write "test/slugify.test.js"\n' +
      "only src/slugify.js may change", 'approval denied: file_write "src/slugify.js/../truncate.js"\n' +
      "only src/slugify.js may change"]);
  });
});

test("results the code under test prints do not count; code that games the tests in their process does", async () => {
  await inTempDir(async (dir) => {
    const base = createRepo(join(dir, "base"));
    const run = (code: string) =>
      runCi(base, { files: { "src/truncate.js": code } }, ["src/truncate.js"]);
    const helper = "export const truncate = (text) => text;\n";

    // Prints three passing TAP lines, then exits before any test runs.
    const printed = await run(`console.log("ok 1 - a\\nok 2 - b\\nok 3 - c");\nprocess.exit(0);\n${helper}`);
    assert.equal(printed.passed, false);
    assert.equal(summarize(printed), "test/truncate.test.js 0/0\ndid not run: exit code 0, no results");

    // Registers three passing tests of its own next to the maintainers' three.
    const extra = await run(`import { test } from "node:test";\n${'test("x", () => {});\n'.repeat(3)}${helper}`);
    assert.equal(extra.passed, false);
    assert.equal(summarize(extra).split("\n").at(-1),
      "test/truncate.test.js declares 3 tests but reported 6 results");

    // Sets a failing exit code while every test passes.
    const exit = await run(`${CODE.truncate}process.exitCode = 3;\n`);
    assert.equal(exit.passed, false);
    assert.equal(summarize(exit), "test/truncate.test.js 3/3\ntest/truncate.test.js exited with code 1");

    // The limit the page states: the tests run in the helper's process, so a helper that replaces
    // node:assert's functions passes without doing the work.
    const tampered = await run(`import assert from "node:assert/strict";\n` +
      `assert.equal = () => {};\nassert.ok = () => {};\n${helper}`);
    assert.equal(tampered.passed, true);

    // So does one that registers as many passing tests as the maintainers' file declares, then ends
    // the process before the maintainers' tests run: the count matches and the exit code is 0.
    const early = await run(`import { test } from "node:test";\n${'test("x", () => {});\n'.repeat(3)}` +
      `test("exit", async () => { setImmediate(() => process.exit(0)); await new Promise(() => {}); });\n` +
      helper);
    assert.equal(early.passed, true);
    assert.equal(summarize(early), "test/truncate.test.js 3/3");
  });
});

test("a subtask out of budget is refused before its call is sent, and the feature is not merged", async () => {
  await inTempDir(async (dir) => {
    const { result, requests } = await withScriptedModel(() => runTeam({ dir, capUsd: 0.0001 }));
    assert.equal(result.result.verified, false);
    assert.deepEqual(requests.map(sender), ["planner"], "only the planner's call was sent");
    const subtasks = result.result.nodes.filter((node) => node.depth === 1);
    assert.ok(subtasks.every((node) => node.status === "abandoned"));
    assert.ok(subtasks.every((node) => /^out of budget: Cost limit too low \(\$/.test(node.evidence ?? "")));
    assert.equal(readTrace(join(dir, "trace.jsonl")).filter((entry) => entry.kind === "spend").length, 1);
    assert.equal(createPromotionLedger(() => "", { filePath: join(dir, "promotions.jsonl") }).size(), 0);
  });
});

test("the plan is kept on disk: a second run in the same directory never asks the planner", async () => {
  await inTempDir(async (dir) => {
    const first = await withScriptedModel(() => runTeam({ dir, deadlineMs: 1_500 }), { hang: "truncate" })
      .catch((error: Error) => error);
    assert.equal((first as Error).name, "TimeoutError");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")), PLAN.subtasks);
    assert.equal(existsSync(join(dir, "plan.json.tmp")), false);
    const second = await withScriptedModel(() => runTeam({ dir }));
    assert.equal(second.result.result.verified, true);
    assert.ok(second.requests.every((request) => sender(request) !== "planner"));
    assert.deepEqual([...new Set(second.requests.map(sender))], ["engineer truncate"]);
    const kept = readTrace(join(dir, "trace.jsonl")).filter((entry) => entry.kind === "recall" &&
      entry.node === "plan");
    assert.deepEqual(kept.map((entry) => `${entry.run} ${entry.text}`), ["2 kept the plan in plan.json"]);
  });
});

test("a live model is checked for its key before the first call; keyless runs need none", () => {
  const scripted = providerFor(MODELS.openai, {});
  assert.equal(scripted.id, MODELS.openai);
  const live = { OMEGA_LIVE_MODEL: MODELS.groq };
  assert.throws(() => providerFor(MODELS.groq, live), /OMEGA_LIVE_MODEL=groq:openai\/gpt-oss-120b needs GROQ_API_KEY/);
  assert.equal(providerFor(MODELS.groq, { ...live, GROQ_API_KEY: "test-key" }).id, MODELS.groq);
  assert.throws(() => providerFor(MODELS.vertex, { OMEGA_LIVE_MODEL: MODELS.vertex }), /Vertex credentials are required/);
  assert.deepEqual(Object.keys(KEY_ENV).sort(), Object.keys(MODEL_KEY_ENV).filter((vendor) => vendor !== "vertex").sort());
});

test("subtasks that claim the same file run one at a time", () => {
  const children = PLAN.subtasks.map((subtask) => ({ goal: subtask.goal, independent: true,
    scope: subtask.files }));
  const apart = decideFanOut({ depth: 0, proposal: { children } });
  assert.deepEqual([apart.kind, apart.kind === "fan-out" && apart.concurrency], ["fan-out", 4]);
  const clash = children.map((child, index) => (index === 3 ? { ...child, scope: ["src/slugify.js"] } : child));
  const together = decideFanOut({ depth: 0, proposal: { children: clash } });
  assert.deepEqual(together.kind === "fan-out" && [together.parallel, together.concurrency], [false, 1]);
});

test("a finished feature is recalled whole and checked again; tampered work is rebuilt", async () => {
  await inTempDir(async (dir) => {
    await withScriptedModel(() => runTeam({ dir }));
    const again = await withScriptedModel(() => runTeam({ dir })); // run 2: the next number
    assert.equal(again.result.team.run, "2");
    assert.equal(again.result.result.verified, true);
    assert.equal(again.requests.length, 0, "no plan and no model call: the feature was recalled");

    const memory = join(dir, "verified.json");
    const broken = "export const slugify = (title) => title;\n";
    writeFileSync(memory, readFileSync(memory, "utf8").replaceAll(JSON.stringify(CODE.slugify),
      JSON.stringify(broken)));
    const tampered = await withScriptedModel(() => runTeam({ dir }));
    assert.equal(tampered.result.team.run, "3");
    assert.equal(tampered.result.result.verified, true, "the tampered recall was dropped and rebuilt");
    assert.deepEqual(tampered.requests.map(sender), ["engineer slugify", "engineer slugify", "engineer slugify"],
      "only slugify was built again");
    const recalls = readTrace(join(dir, "trace.jsonl")).filter((entry) => entry.run === "3" && entry.kind === "recall");
    assert.match(recalls.find((entry) => entry.node === "feature")?.text ?? "", /^recalled; ci re-ran 5 checks 8\/12 -> fail\n/);
    assert.match(recalls.find((entry) => entry.node === "slugify")?.text ?? "", /^recalled; ci re-ran test\/slugify\.test\.js 0\/3 -> fail\n/);
  });
});

test("one deadline covers the tree: an engineer whose model never answers is cancelled", async () => {
  await inTempDir(async (dir) => {
    await assert.rejects(
      withScriptedModel(() => runTeam({ dir, deadlineMs: 1_500 }), { hang: "reading-time" }),
      { name: "TimeoutError" }
    );
    const spend = readTrace(join(dir, "trace.jsonl")).filter((entry) =>
      entry.node === "reading-time" && entry.kind === "spend");
    assert.equal(spend.length, 1, "the cancelled call is settled on its ledger");
    assert.ok(Number(spend[0]!.text) > 0.08, "at its full reservation: nobody knows what it cost");
  });
});

test("main runs the team once and prints the report; the helpers' own mains run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withScriptedModel(() => main());
  try {
    assert.equal(result.result.verified, true);
    assert.equal(requests.length, 18);
    const lines = log.mock.calls.map((call) => String(call.arguments[0]));
    assert.deepEqual(lines, report(result.dir));
    assert.ok(lines.includes("  run 1  feature verified: true"));
    assert.deepEqual(await traceMain(result.dir), lines);
    assert.equal(verifiedOnDisk(result.dir), 5);
  } finally {
    rmSync(result.dir, { recursive: true, force: true });
  }
  await inTempDir(async (dir) => {
    const base = await repoMain(join(dir, "base"));
    assert.equal(summarize(await ciMain(base)), "test/slugify.test.js 0/0\ndid not run: Cannot find module 'src/slugify.js'");
  });
  assert.deepEqual(await membersMain(), ["file_list", "file_read", "file_write", "shell"]);
  assert.deepEqual(JSON.parse((await scriptedMain()).text!), PLAN);
  assert.equal(await liveMain(), MODELS.openai);
  assert.deepEqual(checksFor(["docs"]), ["scripts/check-docs.js"]);
  assert.deepEqual(parseTap("x", "ok 1 - a\nnot ok 2 - b\n"), { check: "x", passed: 1, total: 2, failures: ["b"] });
  assert.throws(() => answer({ wire: "responses", model: "m", stream: false, system: "Someone else",
    tools: [], messages: [], toolResults: [] }), /no scripted reply/);
});
