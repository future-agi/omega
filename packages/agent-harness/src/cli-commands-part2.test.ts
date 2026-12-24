import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLI, PLAIN_RUN_STDERR, runCli, useCliHome, work } from "./cli-commands.fixture.js";

// Real child processes through tsx; the env is scrubbed of every vendor key so "not ready" is a fact. The CLI runner is
// in cli-commands.fixture.ts; the other half of cli-commands.test.ts's cases (agent-harness run's later ones and the bench run report checks), so the two files run side by side.

useCliHome();

describe("agent-harness run", () => {
  it("run with no attempts flag prints the stdout and stderr of the CLI without the attempts option", async () => {
    const plain = await runCli(["run", "x", "--model", "echo"]);
    // Recorded from the CLI before the attempts option was added, for this scripted run (the process id normalized).
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toBe("Echo: x\n");
    expect(plain.stderr.replace(/\(node:\d+\)/gu, "(node)")).toBe(PLAIN_RUN_STDERR);
  }, 180_000);

  it("runs as before with --attempts 1 and no budget: the same output and the same lines on stderr", async () => {
    const plain = await runCli(["run", "x", "--model", "echo"]);
    const one = await runCli(["run", "x", "--model", "echo", "--attempts", "1"]);
    expect(plain.status, plain.stderr).toBe(0);
    expect(one.status, one.stderr).toBe(0);
    expect(one.stdout).toBe(plain.stdout);
    const unpid = (text: string): string => text.replace(/\(node:\d+\)/gu, "(node)");
    expect(unpid(one.stderr)).toBe(unpid(plain.stderr));
    expect(one.stderr).not.toContain("attempts");
  }, 180_000);

  it("refuses --attempts-seed-base without --attempts, or with a value that is not a safe whole number, with exit 2 naming the flag", async () => {
    const budget = ["--attempts", "1", "--attempts-budget-usd", "1", "--attempts-budget-sec", "60"];
    const cases: readonly (readonly string[])[] = [
      ["--attempts-seed-base", "7"],
      ...["1.5", "x7", "-1", "9007199254740993"].map((value) => [
        ...budget,
        "--attempts-seed-base",
        value,
      ]),
    ];
    for (const flags of cases) {
      const bad = await runCli(["run", "x", "--model", "echo", ...flags]);
      expect(bad.status, flags.join(" ")).toBe(2);
      expect(bad.stderr, flags.join(" ")).toContain("--attempts-seed-base");
      expect(bad.stderr).not.toContain("[agent-harness] profile=");
    }
  }, 180_000);

  it("refuses an --attempts-grader-path that is relative or not normalized, or given without --attempts, with exit 2 naming the flag", async () => {
    const budget = ["--attempts", "1", "--attempts-budget-usd", "1", "--attempts-budget-sec", "60"];
    const cases: readonly (readonly string[])[] = [
      [...budget, "--attempts-grader-path", "rel/x"],
      [...budget, "--attempts-grader-path", "/a/../b"],
      [...budget, "--attempts-grader-path", "/a/./b"],
      ["--attempts-grader-path", "/abs"],
    ];
    for (const flags of cases) {
      const bad = await runCli(["run", "x", "--model", "echo", ...flags]);
      expect(bad.status, flags.join(" ")).toBe(2);
      expect(bad.stderr, flags.join(" ")).toContain("--attempts-grader-path");
      expect(bad.stderr).not.toContain("[agent-harness] profile=");
    }
  }, 180_000);

  it("validates every repeat of --attempts-grader-path, and refuses one given without a value", async () => {
    const budget = ["--attempts", "1", "--attempts-budget-usd", "1", "--attempts-budget-sec", "60"];
    const cases: readonly (readonly string[])[] = [
      [...budget, "--attempts-grader-path", "/a", "--attempts-grader-path", "rel"],
      [...budget, "--attempts-grader-path"],
    ];
    for (const flags of cases) {
      const bad = await runCli(["run", "x", "--model", "echo", ...flags]);
      expect(bad.status, flags.join(" ")).toBe(2);
      expect(bad.stderr, flags.join(" ")).toContain("--attempts-grader-path");
      expect(bad.stderr).not.toContain("[agent-harness] profile=");
    }
  }, 180_000);

  it("runs --attempts 1 with --attempts-seed-base and no budget as a plain run: the same stdout and stderr", async () => {
    const seeded = await runCli([
      "run",
      "x",
      "--model",
      "echo",
      "--attempts",
      "1",
      "--attempts-seed-base",
      "7",
    ]);
    expect(seeded.status, seeded.stderr).toBe(0);
    expect(seeded.stdout).toBe("Echo: x\n");
    expect(seeded.stderr.replace(/\(node:\d+\)/gu, "(node)")).toBe(PLAIN_RUN_STDERR);
  }, 180_000);

  it("reports a grader path that exists on --attempts-grader-path, and stays quiet when that path is absent", async () => {
    const root = mkdtempSync(join(tmpdir(), "ah-cli-grader-"));
    try {
      const custom = join(root, "custom-grader");
      const budget = [
        "run",
        "x",
        "--model",
        "echo",
        "--attempts",
        "1",
        "--attempts-budget-usd",
        "1",
        "--attempts-budget-sec",
        "60",
      ];
      const absent = await runCli([...budget, "--attempts-grader-path", custom]);
      expect(absent.status, absent.stderr).toBe(0);
      expect(absent.stderr).not.toContain("grader_path_present");
      mkdirSync(custom);
      writeFileSync(join(custom, "decoy.txt"), "decoy\n");
      const planted = await runCli([...budget, "--attempts-grader-path", custom]);
      expect(planted.status, planted.stderr).toBe(0);
      expect(planted.stderr).toContain("attempts.grader_path_present count=1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("reports unknown profiles, unknown vendors and a missing Vertex credential as exit-1 errors", async () => {
    const profile = await runCli(["run", "x", "--profile", "bogus"]);
    expect(profile.status).toBe(1);
    expect(profile.stderr).toContain('Unknown profile "bogus"');
    const vendor = await runCli(["run", "x", "--model", "nosuch:foo"]);
    expect(vendor.status).toBe(1);
    expect(vendor.stderr).toContain("Unknown model vendor 'nosuch'");
    const noCreds = await runCli(["run", "x"]);
    expect(noCreds.status).toBe(1);
    expect(noCreds.stderr).toContain("No Vertex service-account file configured");
  }, 90_000);

  it("--max-concurrent-subtasks needs a society profile and a whole number from 1 to 32, else exit 2 before the agent is built", async () => {
    const solo = await runCli(["run", "x", "--model", "echo", "--max-concurrent-subtasks", "3"]);
    expect(solo.status, solo.stderr).toBe(2);
    expect(solo.stderr).toContain(
      '--max-concurrent-subtasks needs a society profile (--profile society); "full" runs no society',
    );
    expect(solo.stderr).not.toContain("[agent-harness] profile=");
    // "0" comes first: a CLI that does not say the range fails on it, before a value it would take (33) runs a society.
    for (const value of ["0", "33", "-1", "2.5", "abc", "1000"]) {
      const bad = await runCli([
        "run",
        "x",
        "--model",
        "echo",
        "--profile",
        "society",
        "--max-concurrent-subtasks",
        value,
      ]);
      expect(bad.status, value).toBe(2);
      expect(bad.stderr).toContain(
        `--max-concurrent-subtasks expects a whole number from 1 to 32, got "${value}"`,
      );
      expect(bad.stderr).not.toContain("[agent-harness] profile=");
    }
    // 32, the cap, is taken: the CLI goes on to build the agent, which stops here on the unknown model vendor.
    const taken = await runCli([
      "run",
      "x",
      "--model",
      "nosuch:foo",
      "--profile",
      "society",
      "--max-concurrent-subtasks",
      "32",
    ]);
    expect(taken.status).toBe(1);
    expect(taken.stderr).toContain("Unknown model vendor 'nosuch'");
  }, 180_000);

  it("--society-integrator takes rewrite or verifier-only on a society profile, else exit 2 before the agent is built", async () => {
    const solo = await runCli(["run", "x", "--model", "echo", "--society-integrator", "rewrite"]);
    expect(solo.status, solo.stderr).toBe(2);
    expect(solo.stderr).toContain(
      '--society-integrator needs a society profile (--profile society); "full" runs no society',
    );
    expect(solo.stderr).not.toContain("[agent-harness] profile=");
    for (const value of ["sideways", "Rewrite", "verifier"]) {
      const bad = await runCli([
        "run",
        "x",
        "--model",
        "echo",
        "--profile",
        "society",
        "--society-integrator",
        value,
      ]);
      expect(bad.status, value).toBe(2);
      expect(bad.stderr).toContain(
        `--society-integrator expects rewrite or verifier-only, got "${value}"`,
      );
      expect(bad.stderr).not.toContain("[agent-harness] profile=");
    }
    // Each value is taken, with --max-concurrent-subtasks too: the CLI goes on to build the agent, which stops on the unknown vendor.
    for (const value of ["rewrite", "verifier-only"]) {
      const taken = await runCli([
        "run",
        "x",
        "--model",
        "nosuch:foo",
        "--profile",
        "society",
        "--max-concurrent-subtasks",
        "2",
        "--society-integrator",
        value,
      ]);
      expect(taken.status, value).toBe(1);
      expect(taken.stderr).toContain("Unknown model vendor 'nosuch'");
    }
    const usage = await runCli(["run"]);
    expect(usage.stderr).toContain("[--society-integrator rewrite|verifier-only]");
  }, 240_000);
});

describe("agent-harness bench run -> report artifacts", () => {
  it("--tasks/--trials select exactly those attempts and write attempts, run.json, scorecard and report", async () => {
    const out = work("tasks");
    try {
      const r = await runCli([
        "bench",
        "run",
        "smoke",
        "--model",
        "echo",
        "--tasks",
        "answer-pong",
        "--trials",
        "3",
        "--out",
        out,
      ]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe(`smoke: 3/3 passed · report at ${join(out, "report.md")}\n`);
      const attempts = readFileSync(join(out, "attempts.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(attempts.map((a) => [a.taskId, a.trialIndex])).toEqual([
        ["answer-pong", 0],
        ["answer-pong", 1],
        ["answer-pong", 2],
      ]);
      expect(attempts.map((a) => a.result.surfaceParityAttestation.facts.maxTurns)).toEqual([
        { known: true, value: 10_000 },
        { known: true, value: 10_000 },
        { known: true, value: 10_000 },
      ]);
      const card = JSON.parse(readFileSync(join(out, "scorecard.json"), "utf8"));
      expect(card.rollup).toMatchObject({
        benchId: "smoke",
        tasks: 1,
        trials: 3,
        passed: 3,
        passRate: 1,
      });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  it("a failing bench (toolcall under echo) scores 1/5, attributes the failures, and still exits 0", async () => {
    const out = work("toolcall");
    try {
      const r = await runCli(["bench", "run", "toolcall", "--model", "echo", "--out", out]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("toolcall: 1/5 passed");
      expect(r.stderr).toContain(
        "single-weather t0: fail (expected exactly 1 call(s), recorded 0)",
      );
      expect(r.stderr).toContain("no-tool-arithmetic t0: PASS");
      const failures = JSON.parse(readFileSync(join(out, "failure-patterns.json"), "utf8"));
      expect(failures).toMatchObject({ attempts: 5, passed: 1, failures: 4 });
      expect(failures.categories[0].count).toBeGreaterThan(0);
      const gated = await runCli([
        "bench",
        "run",
        "toolcall",
        "--model",
        "echo",
        "--out",
        out,
        "--min-pass",
        "5",
      ]);
      expect(gated.status).toBe(1);
      expect(gated.stderr).toContain("1 passed, below --min-pass 5");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 180_000);

  it("coding-local under echo fails the exec grader and is attributed gave_up_early", async () => {
    const out = work("dataset");
    try {
      const r = await runCli([
        "bench",
        "run",
        "coding-local",
        "--model",
        "echo",
        "--limit",
        "1",
        "--out",
        out,
      ]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("coding-local: 0/1 passed");
      expect(readFileSync(join(out, "failure-patterns.json"), "utf8")).toContain("gave_up_early");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  it("bench report regenerates the three artifacts from run.json and prints the report path", async () => {
    const out = work("report");
    try {
      expect(
        (await runCli(["bench", "run", "smoke", "--model", "echo", "--limit", "1", "--out", out]))
          .status,
      ).toBe(0);
      for (const f of ["scorecard.json", "failure-patterns.json", "report.md"])
        rmSync(join(out, f));
      const r = await runCli(["bench", "report", out]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe(`${join(out, "report.md")}\n`);
      for (const f of ["scorecard.json", "failure-patterns.json", "report.md"])
        expect(existsSync(join(out, f)), f).toBe(true);
      expect(readFileSync(join(out, "report.md"), "utf8")).toContain("# Bench report: smoke");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  it("bench report without a dir, or a dir with no run.json, is a usage error (exit 2)", async () => {
    expect((await runCli(["bench", "report"])).status).toBe(2);
    const empty = work("empty");
    mkdirSync(join(empty, "x"));
    const r = await runCli(["bench", "report", empty]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("must contain run.json");
    writeFileSync(join(empty, "run.json"), "{not json");
    const broken = await runCli(["bench", "report", empty]);
    expect(broken.status).toBe(1);
    expect(broken.stderr).toContain("[agent-harness] error:");
    rmSync(empty, { recursive: true, force: true });
  }, 90_000);
});
