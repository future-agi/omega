// Offline output regressions: copy each demo into a temporary fixture.
// Only the provider export is replaced; the built source-string engine is real.
// These checks are not live-provider or integrated society-restart evidence.
// Run: node --test examples/rsi/demo-output.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = fileURLToPath(new URL(".", import.meta.url));
const core = new URL("../../packages/core/dist/index.js", import.meta.url).href;
const functionDemo = "self-improvement-demo.mjs";
const recordsDemo = "memory-archive-restore-demo.mjs";
const overclaims = /\b(?:runnable proofs?|proven|anti-theater|consciousness|self[- ]improv(?:e|es|ed|ing)|improving|better|learn(?:s|ed|ing)|SOTA|perfect|rewrit(?:e|es|ing) (?:its|their) own|fresh society|remembered|didn't restart)\b/i;

function runDemo(t, name, { candidate = "solved", seed } = {}) {
  const root = mkdtempSync(join(tmpdir(), "omega-rsi-output-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "examples", "rsi", name);
  const fixtureCore = join(root, "packages", "core", "dist", "index.js");
  for (const path of [script, fixtureCore]) mkdirSync(dirname(path), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
  let source = readFileSync(join(here, name), "utf8");
  // One additional control varies only the seed, so a fixed 3/7 report also fails.
  if (seed !== undefined) {
    assert.equal(source.split('let SOURCE = "(n) => n";').length, 2);
    source = source.replace('let SOURCE = "(n) => n";', `let SOURCE = ${JSON.stringify(seed)};`);
  }
  writeFileSync(script, source);
  writeFileSync(fixtureCore, `
export { recursivelySelfImprove, hashSource } from ${JSON.stringify(core)};
export class ChatCompletionsCompatibleProvider {
  async generate(request) {
    const prompt = request.messages.map(message => message.content).join("\\n");
    if (/Fibonacci/.test(prompt)) return { content: process.env.RSI_FIXTURE_CANDIDATE === "unchanged"
      ? "(n) => n" : "(n) => { let a = 0, b = 1; for (let i = 0; i < n; i++) [a, b] = [b, a + b]; return a; }" };
    if (/square of n/.test(prompt)) return { content: process.env.RSI_FIXTURE_CANDIDATE === "unchanged"
      ? "(n) => 0" : "(n) => n * n" };
    throw new Error("Unexpected fixture prompt");
  }
}
`);
  const preload = join(root, "block-fetch.mjs");
  writeFileSync(preload, 'globalThis.fetch = async () => { throw new Error("Network forbidden in output fixture"); };\n');
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, script], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    // Do not inherit credentials or provider/session configuration.
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      OPENAI_API_KEY: "fixture-only-not-a-credential",
      RSI_FIXTURE_CANDIDATE: candidate
    }
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test("Fibonacci output reports the measured seed count and score", (t) => {
  const output = runDemo(t, functionDemo);
  assert.match(output, /baseline: 3\/7 cases \(42\.9%\)/);
  assert.match(output, /case scores: baseline 42\.9% -> final 100\.0%/);
  assert.doesNotMatch(output, /\b0%\s*->\s*100%/);
});

test("an unchanged function reports the same measured start and end scores", (t) => {
  const output = runDemo(t, functionDemo, { candidate: "unchanged" });
  assert.match(output, /baseline: 3\/7 cases \(42\.9%\)/);
  assert.match(output, /case scores: baseline 42\.9% -> final 42\.9%/);
});

test("the baseline report follows an alternate seed rather than a fixed fraction", (t) => {
  const output = runDemo(t, functionDemo, { seed: "(n) => 0" });
  assert.match(output, /baseline: 1\/7 cases \(14\.3%\)/);
  assert.match(output, /case scores: baseline 14\.3% -> final 100\.0%/);
});

test("README describes toy mechanisms without achievement claims", () => {
  let text = readFileSync(join(here, "README.md"), "utf8");
  // Retained historical filenames are references, not prose claims.
  for (const name of [functionDemo, recordsDemo]) text = text.replaceAll(name, "demo-file");
  assert.doesNotMatch(text, overclaims);
  assert.match(text, /scripted toy/i);
  assert.match(text, /string-held function/i);
  assert.match(text, /in-process/i);
  assert.match(text, /handcrafted lesson objects/i);
  assert.match(text, /Integrated framework-source changes and society restarts are not exercised by these examples\./);
});

test("function demo output describes function-string scoring", (t) => {
  const output = runDemo(t, functionDemo);
  assert.doesNotMatch(output, overclaims);
  assert.match(output, /string-held function/i);
});

test("record demo output describes same-process JSON and a separate function task", (t) => {
  const output = runDemo(t, recordsDemo);
  assert.doesNotMatch(output, overclaims);
  assert.match(output, /handcrafted lesson objects/i);
  assert.match(output, /same process/i);
  assert.match(output, /serialized content hash match: true/);
  assert.match(output, /separate square-function task/i);
  assert.match(output, /No running society was restarted\./);
});


// Pin mechanism descriptions without executing the source-editing or benchmark loops.
const researchHeaders = {
  "self-develop.mjs": "// CODE-WORKER CANDIDATE LOOP — edit source in a separate git worktree and run tests.",
  "framework-rsi.mjs": "// FRAMEWORK CANDIDATE LOOP — edit selected paths and compare recorded task rewards.",
  "bootstrap.mjs": "// CHILD-PROCESS CANDIDATE LOOP — spawn a source-editing child and record its result.",
  "society-improve.mjs": "// ROLE-MANDATE CANDIDATE LOOP — generate JSON and score a selected benchmark task.",
  "society-improve-batch.mjs": "// BATCH ROLE-MANDATE LOOP — select candidate JSON by the mean recorded task reward.",
  "tb2-failure-sweep.sh": "# TASK SWEEP — invoke the role-mandate candidate script for each supplied task.",
  "tb2-improve-loop.sh": "# TASK-SELECTION LOOP — scan recorded rewards and invoke a bounded task sweep.",
  "tb2-rolling-loop.sh": "# ROLLING TASK BATCH — run the batch script and refill from recorded task failures."
};
const researchOutputLines = {
  "self-develop.mjs": [
    "console.log(`[selfdev] metadata gen=${consciousness.generation} memories=${consciousness.memory.length} recorded notes=${consciousness.learnings.length}`);",
    "console.log(`[selfdev] baseline @omega/${pkg} suiteGreen=${baselineGreen} (initial fitness set to 0)`);",
    "console.log(`[selfdev] candidate loop stopped=${result.stoppedReason} finalFitness=${result.finalFitness.toFixed(3)} (initial fitness set to 0)`);",
    "  console.log(\"[selfdev] merge-back not attempted — rollback requested\");"
  ],
  "framework-rsi.mjs": [
    "console.log(`[fwrsi] === FRAMEWORK CANDIDATE LOOP | tasks=[${tasks.join(\", \")}] | maxGen=${maxGenerations} ===`);",
    "    console.log(`[fwrsi] GEN ${gen}: SELECTED — candidate met the recorded reward checks. commit=${entry.commit?.slice(0, 10) ?? \"—\"}`);",
    "    console.log(`[fwrsi] GEN ${gen}: REJECTED — candidate did not meet the reward checks; revert requested.`);",
    "console.log(`\\n[fwrsi] === DONE: best mean=${best.mean.toFixed(3)} ${JSON.stringify(best.perTask)} — recorded task rewards ===`);"
  ],
  "bootstrap.mjs": [
    "console.log(`[bootstrap] === CHILD-PROCESS CANDIDATE LOOP | goal=\"${goal}\" pkg=${pkg} iters=${maxIterations} genPerSpin=${maxGenPerSpin} ===`);",
    "console.log(`\\n[bootstrap] === DONE: ${mergedCount} reported merge(s) over ${maxIterations} max spins ===`);"
  ],
  "society-improve.mjs": [
    "console.log(`[rsi] === ROLE-MANDATE CANDIDATE LOOP for \"${task}\" | maxGenerations=${maxGenerations} ===`);",
    "console.log(`[rsi] final metadata generation: ${result.finalConsciousness.generation}`);"
  ],
  "society-improve-batch.mjs": [
    "console.log(`[batch-rsi] === BATCH ROLE-MANDATE LOOP | tasks=[${batch.join(\", \")}] | maxGen=${maxGenerations} ===`);"
  ]
};

for (const [name, expected] of Object.entries(researchHeaders)) {
  test(`research scripts: ${name} header describes its mechanism`, () => {
    const lines = readFileSync(join(here, name), "utf8").split("\n");
    assert.equal(lines[name.endsWith(".sh") ? 1 : 0], expected);
  });
  test(`research scripts: ${name} comments avoid achievement claims`, () => {
    const comments = readFileSync(join(here, name), "utf8").split("\n")
      .filter(line => /^\s*(?:\/\/|#(?![!]))/.test(line)).join("\n");
    assert.doesNotMatch(comments, overclaims);
    assert.doesNotMatch(comments, /\b(?:self[- ]improvement|self[- ]developing|self[- ]modif\w*|compound|safe by construction|cannot fool|nothing unsafe)\b/i);
  });
}
for (const [name, expectedLines] of Object.entries(researchOutputLines)) {
  test(`research scripts: ${name} output labels remain mechanism-only`, () => {
    const lines = readFileSync(join(here, name), "utf8").split("\n");
    for (const expected of expectedLines) assert.ok(lines.includes(expected), `${name}: missing exact output pin ${expected}`);
  });
}

// Round 3 pins are static-source/output-label checks, not execution of research loops.
const round3Pins = [
  {
    "finding": "FH-1",
    "path": "../README.md",
    "line": "| `rsi/tb2-*.sh` | Call `rsi/society-improve*.mjs` directly or via the sweep to launch Terminal-Bench, rewrite `examples/terminal-bench/society-roles.json` and attempt git commits. Logs go under `/tmp`; the sweep also appends a scorecard there. |"
  },
  {
    "finding": "FH-2",
    "path": "bootstrap.mjs",
    "line": "// A dirty tree exits 2. The loop stops at the limit or after two consecutive non-merge results."
  },
  {
    "finding": "FH-3",
    "path": "framework-rsi.mjs",
    "line": "// A candidate is selected when its mean exceeds the current selected mean (initially the baseline) and none"
  },
  {
    "finding": "FH-A1-baseline",
    "path": "framework-rsi.mjs",
    "line": "console.log(`[fwrsi] baseline: running selected Terminal-Bench tasks and reading recorded rewards...`);"
  },
  {
    "finding": "FH-A1-candidate",
    "path": "framework-rsi.mjs",
    "line": "  console.log(`[fwrsi] GEN ${gen}: running selected Terminal-Bench tasks with candidate edits and reading recorded rewards...`);"
  },
  {
    "finding": "FH-A2",
    "path": "framework-rsi.mjs",
    "line": "    try { execSync(`cd ${REPO} && git add ${edits.map((f) => `\"${f}\"`).join(\" \")} && git commit -q -m \"rsi(framework gen ${gen}): recorded mean reward delta +${(cand.mean - best.mean).toFixed(2)} — ${goal.replace(/[\\`\"$\\\\]/g, \"\").slice(0, 56)}\"`, { stdio: \"ignore\" }); entry.commit = execSync(`git -C ${REPO} rev-parse HEAD`, { encoding: \"utf8\" }).trim(); } catch (e) { console.log(`[fwrsi] commit skipped: ${String(e.message).slice(0, 100)}`); }"
  },
  {
    "finding": "FH-A3",
    "path": "tb2-rolling-loop.sh",
    "line": "  [ -z \"${BATCH// }\" ] && { echo \"[rolling] no selected tasks below the recorded reward threshold. done.\"; break; }"
  },
  {
    "finding": "FH-A4",
    "path": "bootstrap.mjs",
    "line": "// Attempts to revert rejected changes and commit reported merges; each spin is logged in JSON."
  }
];
for (const { finding, path, line } of round3Pins) {
  test(`r3 wording: ${finding} matches the script mechanism`, () => {
    const lines = readFileSync(join(here, path), "utf8").split("\n");
    assert.ok(lines.includes(line), `${finding}: missing exact source/output line ${line}`);
  });
}

test("r3 wording: every internal-tooling table row avoids outcome claims", () => {
  const text = readFileSync(join(here, "../README.md"), "utf8");
  const table = text.split("### Internal tooling\n")[1];
  assert.ok(table, "internal-tooling table must remain discoverable");
  const rows = table.split("\n").filter(line => line.startsWith("| `"));
  assert.deepEqual(rows.map(row => row.split("|")[1].trim()), [
    "`rsi/bootstrap.mjs`",
    "`rsi/framework-rsi.mjs`",
    "`rsi/society-improve.mjs`, `rsi/society-improve-batch.mjs`",
    "`rsi/self-develop.mjs`",
    "`rsi/tb2-*.sh`",
    "`fleet-evolve.mjs`"
  ]);
  for (const row of rows) {
    const description = row.split("|")[2];
    assert.doesNotMatch(description, overclaims);
    assert.doesNotMatch(description, /\b(?:improvement loops?|self[- ]improvement|learns? from experience|cheaper|faster|fewer mistakes)\b/i);
  }
});

// Round 5 exact-line pins are static checks, not execution of the research loops.
const round5Pins = [
  {
    "unit": "society-improve.mjs:71",
    "path": "society-improve.mjs",
    "line": "    JSON.parse(json); // validate (a parse error throws out of recursivelySelfImprove and ends the run)"
  },
  {
    "unit": "guard.test.mjs:9",
    "path": "guard.test.mjs",
    "line": "// invocation; OMEGA_REPO_ROOT points both scripts at a temporary fixture directory,"
  },
  {
    "unit": "tb2-improve-loop.sh:19",
    "path": "tb2-improve-loop.sh",
    "line": "echo \"[loop] lane free. selecting tasks whose best recorded reward is below 1.0 across all jobs...\""
  },
  {
    "unit": "bootstrap.mjs:152",
    "path": "bootstrap.mjs",
    "line": "  if (noMergeStreak >= 2) { console.log(`[bootstrap] STOP: ${noMergeStreak} consecutive non-merge spins.`); break; }"
  },
  {
    "unit": "README.md:69",
    "path": "../README.md",
    "line": "| `rsi/bootstrap.mjs` | Spawns `rsi/self-develop.mjs` to propose source changes, attempts reverts (`git checkout`, `git clean`) and git commits, and records spin results as JSON. For reported compiled-source changes it attempts package dist rebuilds with `pnpm`; its child attempts dependency symlinks in worktrees and a `node_modules/.bin/node` symlink write in the target checkout. It refuses a dirty tree (exit 2). Use a throwaway clone; do not invoke this script to avoid these operations. |"
  },
  {
    "unit": "README.md:70",
    "path": "../README.md",
    "line": "| `rsi/framework-rsi.mjs` | Runs a code worker in place and selected Terminal-Bench tasks to compare recorded rewards. It attempts to revert reported paths outside `examples/omega-tb-bridge.mjs`, `examples/terminal-bench/society-roles.json` and `packages/core/src/`, attempts git commits for selected edits and reverts for rejected edits, attempts core dist rebuilds with `pnpm` when core source is touched, and attempts a `node_modules/.bin/node` symlink write in the checkout. Needs `OMEGA_ENV_FILE` with an OpenAI key. Use a throwaway clone; do not invoke this script to avoid these operations. |"
  },
  {
    "unit": "README.md:71",
    "path": "../README.md",
    "line": "| `rsi/society-improve.mjs`, `rsi/society-improve-batch.mjs` | Rewrite `examples/terminal-bench/society-roles.json`, run Terminal-Bench and attempt git commits; commit success is not checked. |"
  },
  {
    "unit": "README.md:72",
    "path": "../README.md",
    "line": "| `rsi/self-develop.mjs` | Runs a coding worker and package tests in a separate git worktree, then may copy selected files back after verification in a second worktree. It attempts dependency-directory symlinks into both worktrees and a `node_modules/.bin/node` symlink write in the target checkout to configure command resolution; dependencies are shared, not isolated. JSON metadata and result-file writes are best-effort. Use a throwaway clone; do not invoke this script to avoid these operations. |"
  },
  {
    "unit": "framework-rsi.mjs:8",
    "path": "framework-rsi.mjs",
    "line": "// A commit is attempted for selected edits; failure is logged, but the candidate still becomes the comparison baseline and its entry is appended to the JSONL ledger."
  },
  {
    "unit": "README.md:74",
    "path": "../README.md",
    "line": "| `fleet-evolve.mjs` | Runs model-backed Terminal-Bench configuration trials over SSH on your own fleet. Before each trial on its assigned node, it attempts `pkill -9 -f 'harbor run'` and `rm -rf` on the remote repository's `jobs/*` and the configured log to clear previous runs; this can kill other Harbor runs and delete their job data. There is no cleanup opt-out: do not invoke this script to avoid these operations. It requires `OMEGA_FLEET_KEY` and nonempty `OMEGA_FLEET_IPS`; no fleet ships with the repository. |"
  }
];
for (const { unit, path, line } of round5Pins) {
  test(`r5 wording: ${unit} pins the exact source line`, () => {
    const lines = readFileSync(join(here, path), "utf8").split("\n");
    assert.ok(lines.includes(line), `${unit}: missing exact source/output line ${line}`);
  });
}
