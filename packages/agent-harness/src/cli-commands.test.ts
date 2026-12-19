import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BENCH_REGISTRY } from "./bench/registry.js";
import { listModelVendors } from "./agent/provider.js";
import { CLI, runCli, useCliHome, work } from "./cli-commands.fixture.js";

// Real child processes through tsx; the env is scrubbed of every vendor key so "not ready" is a fact. The CLI runner is
// in cli-commands.fixture.ts; the rest of agent-harness run's cases and the bench run report checks are in cli-commands-part2.test.ts, so the two files run side by side.

useCliHome();

describe("agent-harness models", () => {
  it("prints one row per vendor; with no keys in the environment only echo is ready", async () => {
    const r = await runCli(["models"]);
    expect(r.status, r.stderr).toBe(0);
    const rows = r.stdout.split("\n").filter((l) => /(✓ ready|✗ not ready)$/.test(l));
    expect(rows).toHaveLength(listModelVendors().length);
    const ready = rows.filter((l) => l.endsWith("✓ ready"));
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatch(/^echo\s+echo\s+\(none\)\s+✓ ready$/);
    expect(rows.find((l) => l.startsWith("openai"))).toMatch(/openai:gpt-4o-mini\s+OPENAI_API_KEY\s+✗ not ready$/);
    expect(r.stdout).toContain('Use: agent-harness run "..." --model');
  }, 90_000);
});

describe("agent-harness run", () => {
  it("without a goal is a usage error (exit 2, nothing on stdout)", async () => {
    const r = await runCli(["run"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage: agent-harness run "<goal>"');
    expect(r.stderr).toContain("--deadline-sec <whole seconds>");
    expect(r.stdout).toBe("");
  }, 90_000);

  it("--swarm before the goal selects four attempts by default and prints its receipt", async () => {
    const dir = work("swarm");
    try {
      const r = await runCli(["run", "--swarm", "say hi", "--model", "echo", "--workdir", dir,
        "--attempts-budget-usd", "1", "--attempts-budget-sec", "20"]);
      expect(r.stderr).toContain("attempts=4");
      expect(r.stderr).toContain('[agent-harness] swarm {"mode":"swarm"');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 90_000);

  it.each([
    ["review", ["--swarm-critic", "review"]],
    ["review", ["--swarm-critic=review"]],
    ["own-check", ["--swarm-critic", "own-check"]],
  ] as const)("selects %s with %j for an echo swarm attempt", async (mode, flags) => {
    const dir = work(`swarm-${mode}`);
    try {
      const r = await runCli(["run", "--swarm", ...flags, "say hi", "--model", "echo", "--workdir", dir,
        "--attempts", "1", "--attempts-budget-usd", "1", "--attempts-budget-sec", "60"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe("Echo: say hi\n");
      const prefix = "[agent-harness] swarm ";
      const line = r.stderr.split("\n").find((entry) => entry.startsWith(prefix));
      expect(line, r.stderr).toBeDefined();
      const receipt = JSON.parse(line!.slice(prefix.length));
      expect(receipt).toMatchObject({ mode: "swarm", criticChecksRun: 1, promotedIndex: -1 });
      expect(receipt.perAttempt).toHaveLength(1);
      if (mode === "review") {
        expect(receipt.perAttempt[0]).toMatchObject({ criticMode: expect.stringMatching(/^(isolated|readonly-fallback)$/u),
          criticMs: expect.any(Number) });
        expect(receipt.perAttempt[0].criticTurns).toBeGreaterThan(0);
        // The spend ledger supplies charged tokens even though echo reports no native usage.
        expect(receipt.perAttempt[0].criticTokens).toBeGreaterThan(0);
      } else {
        expect(receipt.perAttempt[0]).not.toHaveProperty("criticMode");
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 90_000);

  it.each([
    ["invalid", ["--swarm", "--swarm-critic", "bogus"]],
    ["invalid equals", ["--swarm", "--swarm-critic=bogus"]],
    ["empty equals", ["--swarm", "--swarm-critic="]],
    ["missing", ["--swarm", "--swarm-critic"]],
    ["non-swarm", ["--swarm-critic", "review"]],
  ] as const)("rejects a %s --swarm-critic argument before provider resolution", async (_label, flags) => {
    const dir = work("swarm-critic-usage");
    try {
      const r = await runCli(["run", "x", "--model", "nosuch:foo", "--workdir", dir, "--attempts", "1",
        "--attempts-budget-usd", "1", "--attempts-budget-sec", "60", ...flags]);
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain("--swarm-critic");
      expect(r.stderr).not.toContain("Unknown model vendor");
      expect(r.stdout).toBe("");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 90_000);

  it("names --attempts-seed-base and --attempts-grader-path in the usage text of run", async () => {
    const r = await runCli(["run"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--attempts-seed-base");
    expect(r.stderr).toContain("--attempts-grader-path");
  }, 90_000);

  it("runs the composed agent offline: output on stdout, status line on stderr, exit 0", async () => {
    const r = await runCli(["run", "say hi", "--model", "echo", "--workdir", work("run")]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("Echo: say hi\n");
    expect(r.stderr).toContain("[agent-harness] profile=full model=echo");
    expect(r.stderr).toMatch(/status=completed turns=1 toolCalls=0/);
  }, 90_000);

  it("honours --profile and --max-turns, and refuses a --max-turns that is not a positive integer with exit 2 (L01-F5)", async () => {
    const lean = await runCli(["run", "x", "--model", "echo", "--profile", "lean", "--max-turns", "3"]);
    expect(lean.status, lean.stderr).toBe(0);
    expect(lean.stderr).toContain("profile=lean");
    // `3abc` ran with 3, and 0 or -5 ran a task that ended budget_exhausted (rc 1) with no model call.
    for (const value of ["abc", "3abc", "0", "-5"]) {
      const bad = await runCli(["run", "x", "--model", "echo", "--max-turns", value]);
      expect(bad.status, value).toBe(2);
      expect(bad.stderr).toContain(`--max-turns expects a positive integer, got "${value}"`);
      expect(bad.stderr).not.toContain("[agent-harness] profile=");
    }
  }, 180_000);

  it("takes --deadline-sec and its --no-deadline-finish-nudge switch, and refuses a bad or orphaned one with exit 2", async () => {
    const ok = await runCli(["run", "--no-deadline-finish-nudge", "x", "--model", "echo", "--deadline-sec", "600"]);
    expect(ok.status, ok.stderr).toBe(0);
    for (const value of ["abc", "0", "-5", "1e3", "0.001", "0.5", "1.5"]) {
      const bad = await runCli(["run", "x", "--model", "echo", "--deadline-sec", value]);
      expect(bad.status, value).toBe(2);
      expect(bad.stderr).toContain(`--deadline-sec expects a whole number of seconds, 1 or more, got "${value}"`);
    }
    const orphan = await runCli(["run", "x", "--model", "echo", "--no-deadline-finish-nudge"]);
    expect(orphan.status).toBe(2);
    expect(orphan.stderr).toContain("--no-deadline-finish-nudge needs --deadline-sec");
  }, 180_000);

  it("takes --attempts with a USD budget and a wall clock, and refuses a missing or bad one with exit 2 before any model call", async () => {
    const cases: readonly (readonly [readonly string[], string])[] = [
      [["--attempts", "2"], "attempts needs a budget in USD"],
      [["--attempts", "2", "--attempts-budget-usd", "1"], "attempts needs a budget in seconds when the run has no deadline"],
      [["--attempts", "2", "--attempts-budget-usd", "1", "--attempts-budget-sec", "601", "--deadline-sec", "600"], "must not exceed the run deadline"],
      [["--attempts", "0", "--attempts-budget-usd", "1", "--attempts-budget-sec", "60"], "--attempts expects a whole number"],
      [["--attempts-budget-usd", "1"], "need --attempts"],
      [["--attempts", "2", "--attempts-budget-usd", "abc", "--attempts-budget-sec", "60"], "--attempts-budget-usd expects a positive number"],
      [["--attempts", "2", "--attempts-budget-usd", "1", "--attempts-budget-sec", "60"], "--attempts above 1 needs --workdir"],
    ];
    for (const [flags, message] of cases) {
      const bad = await runCli(["run", "x", "--model", "echo", ...flags]);
      expect(bad.status, flags.join(" ")).toBe(2);
      expect(bad.stderr).toContain(message);
      expect(bad.stderr).not.toContain("[agent-harness] profile=");
    }
  }, 180_000);
});

describe("agent-harness bench list / usage", () => {
  it("lists every registry entry with its real status and category", async () => {
    const r = await runCli(["bench", "list"]);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.trimEnd().split("\n");
    // The header, one row per bench (a planned one followed by its integration note), a blank line, and the note on what
    // `wired` and `planned` mean.
    const planned = BENCH_REGISTRY.filter((entry) => entry.status === "planned").length;
    expect(lines).toHaveLength(BENCH_REGISTRY.length + planned + 3);
    expect(lines.at(-1)).toMatch(/^\d+ wired: `bench run <id>` runs them\. \d+ planned: .*no adapter for it ships in this release, and `bench run` refuses it\.$/);
    for (const entry of BENCH_REGISTRY) {
      const line = lines.find((l) => l.startsWith(`${entry.id} `));
      expect(line, entry.id).toBeDefined();
      expect(line).toContain(entry.status);
      expect(line).toContain(entry.category);
      expect(line).toContain(entry.measures);
    }
  }, 90_000);

  it("prints each planned bench's integration note under its row, in neutral words, as the closing note says", async () => {
    const r = await runCli(["bench", "list"]);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines.at(-1)).toContain("planned: each is listed with its integration note");
    const planned = BENCH_REGISTRY.filter((entry) => entry.status === "planned");
    expect(planned.length).toBeGreaterThan(0);
    for (const entry of planned) {
      const row = lines.findIndex((l) => l.startsWith(`${entry.id} `));
      expect(entry.integration, entry.id).toBeDefined();
      expect(lines[row + 1], entry.id).toBe(`${" ".repeat(22)}integration: ${entry.integration}`);
      expect(lines[row + 1], entry.id).not.toMatch(/\byet\b|coming soon|roadmap|later|follow-up|\bsoon\b|\bdefer/iu);
    }
    // A wired bench's row is followed by the next row or the blank line, never by an integration note.
    for (const entry of BENCH_REGISTRY.filter((e) => e.status === "wired")) {
      const row = lines.findIndex((l) => l.startsWith(`${entry.id} `));
      expect(lines[row + 1], entry.id).not.toMatch(/^\s+integration: /u);
    }
  }, 90_000);

  it("`bench` with no or an unknown subcommand prints usage and exits 2", async () => {
    for (const args of [["bench"], ["bench", "frobnicate"]]) {
      const r = await runCli(args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("usage: agent-harness <models|run|bench>");
    }
  }, 90_000);

  it("bench run: missing id and bad --min-pass are exit 2; an unwired bench is exit 1 with the hint", async () => {
    expect((await runCli(["bench", "run"])).status).toBe(2);
    const neg = await runCli(["bench", "run", "smoke", "--model", "echo", "--min-pass", "-1"]);
    expect(neg.status).toBe(2);
    expect(neg.stderr).toContain('--min-pass must be a non-negative integer, got "-1"');
    const frac = await runCli(["bench", "run", "smoke", "--model", "echo", "--min-pass", "1.5"]);
    expect(frac.status).toBe(2);
    const planned = await runCli(["bench", "run", "gaia", "--model", "echo"]);
    expect(planned.status).toBe(1);
    expect(planned.stderr).toContain('No adapter wired for bench "gaia"');
  }, 90_000);

  it("bench run: --max-concurrent-subtasks without a society profile is exit 2, before anything runs or is written", async () => {
    const out = work("concurrent");
    try {
      const r = await runCli(["bench", "run", "smoke", "--model", "echo", "--max-concurrent-subtasks", "2", "--out", join(out, "run")]);
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain('--max-concurrent-subtasks needs a society profile (--profile society); "full" runs no society');
      expect(existsSync(join(out, "run"))).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 90_000);

  it("bench run: --society-integrator without a society profile, or with another value, is exit 2 before anything runs or is written", async () => {
    const out = work("integrator");
    try {
      const solo = await runCli(["bench", "run", "smoke", "--model", "echo", "--society-integrator", "verifier-only", "--out", join(out, "solo")]);
      expect(solo.status, solo.stderr).toBe(2);
      expect(solo.stderr).toContain('--society-integrator needs a society profile (--profile society); "full" runs no society');
      expect(existsSync(join(out, "solo"))).toBe(false);
      const bad = await runCli(["bench", "run", "smoke", "--model", "echo", "--profile", "society", "--society-integrator", "sideways", "--limit", "1", "--out", join(out, "bad")]);
      expect(bad.status, bad.stderr).toBe(2);
      expect(bad.stderr).toContain('--society-integrator expects rewrite or verifier-only, got "sideways"');
      expect(existsSync(join(out, "bad"))).toBe(false);
      const usage = await runCli(["bench", "run"]);
      expect(usage.stderr).toContain("[--society-integrator rewrite|verifier-only]");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  it("bench run: a society profile with no --society-integrator gets the required-outputs verifier and runs it, with no rewrite", async () => {
    const out = work("integrator-default");
    try {
      const r = await runCli(["bench", "run", "smoke", "--model", "echo", "--profile", "society", "--limit", "1", "--out", out]);
      expect(existsSync(join(out, "attempts.jsonl")), r.stderr).toBe(true);
      const attempts = readFileSync(join(out, "attempts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
        readonly result: {
          readonly societyWidth?: { readonly asked: number; readonly ran: number };
          readonly societyWork?: { readonly integration?: Record<string, unknown> };
          readonly societyTelemetry?: { readonly integrator?: Record<string, unknown> };
        };
      });
      expect(attempts).toHaveLength(1);
      const result = attempts[0]!.result, seen = JSON.stringify(result).slice(0, 2_000);
      // The team ran at a width above 1 in copies of a workdir, so it reached the integrating step: a result without it fails here.
      expect(result.societyWidth, seen).toStrictEqual({ asked: 3, ran: 3 });
      expect(result.societyWork?.integration, seen).toMatchObject({ mode: "verifier-only" });
      const integrator = result.societyTelemetry?.integrator;
      expect(integrator, seen).toBeDefined();
      expect(Object.keys(integrator!)).toEqual(expect.arrayContaining([
        "integratorMode", "integratorRan", "integratorVerifyCalls", "integratorRewriteCalls", "memberConflict", "memberConflictPaths", "integratorVerified",
        "integratorChecksRun"]));
      // The smoke tasks name no required outputs, so the verifier ran and had nothing to check: not verified, 0 checks.
      expect(integrator, seen).toMatchObject({ integratorMode: "verifier-only", integratorRan: true, integratorRewriteCalls: 0, integratorVerified: false, integratorChecksRun: 0 });
      expect(integrator!["integratorVerifyCalls"]).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 180_000);

  it("bench run: a --max-concurrent-subtasks outside 1 to 32 is exit 2 and says the range, before anything runs or is written", async () => {
    const out = work("concurrent-range");
    try {
      // "0" first, as in the run case: a CLI that does not say the range fails on it before 33 could start a bench.
      for (const value of ["0", "33"]) {
        const r = await runCli(["bench", "run", "smoke", "--model", "echo", "--profile", "society", "--max-concurrent-subtasks", value, "--limit", "1", "--out", join(out, value)]);
        expect(r.status, r.stderr).toBe(2);
        expect(r.stderr).toContain(`--max-concurrent-subtasks expects a whole number from 1 to 32, got "${value}"`);
        expect(existsSync(join(out, value))).toBe(false);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);
});
