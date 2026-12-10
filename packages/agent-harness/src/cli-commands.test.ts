import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { BENCH_REGISTRY } from "./bench/registry.js";
import { listModelVendors } from "./agent/provider.js";

// Real child processes through tsx; the env is scrubbed of every vendor key so "not ready" is a fact.
const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const HOME = mkdtempSync(join(tmpdir(), "ah-cli-home-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

function runCli(args: readonly string[], cwd = PACKAGE_ROOT): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME, TMPDIR: tmpdir() };
  // Async spawn: a blocking spawnSync starves vitest's worker RPC and raises "Timeout calling onTaskUpdate".
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
  });
}

const work = (name: string): string => mkdtempSync(join(tmpdir(), `ah-cli-${name}-`));

// The stderr of `run x --model echo` with the process id normalized: the pinned output of a plain run.
const PLAIN_RUN_STDERR = "(node) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n" +
  "(Use `node --trace-warnings ...` to show where the warning was created)\n" +
  "[agent-harness] profile=full model=echo\n" +
  "[agent-harness] status=completed turns=1 toolCalls=0\n" +
  "[agent-harness] Verification: unverified \u2014 no verifier judged this answer\n";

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
      ...["1.5", "x7", "-1", "9007199254740993"].map((value) => [...budget, "--attempts-seed-base", value]),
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
    const seeded = await runCli(["run", "x", "--model", "echo", "--attempts", "1", "--attempts-seed-base", "7"]);
    expect(seeded.status, seeded.stderr).toBe(0);
    expect(seeded.stdout).toBe("Echo: x\n");
    expect(seeded.stderr.replace(/\(node:\d+\)/gu, "(node)")).toBe(PLAIN_RUN_STDERR);
  }, 180_000);

  it("reports a grader path that exists on --attempts-grader-path, and stays quiet when that path is absent", async () => {
    const root = mkdtempSync(join(tmpdir(), "ah-cli-grader-"));
    try {
      const custom = join(root, "custom-grader");
      const budget = ["run", "x", "--model", "echo", "--attempts", "1", "--attempts-budget-usd", "1", "--attempts-budget-sec", "60"];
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
    expect(solo.stderr).toContain('--max-concurrent-subtasks needs a society profile (--profile society); "full" runs no society');
    expect(solo.stderr).not.toContain("[agent-harness] profile=");
    // "0" comes first: a CLI that does not say the range fails on it, before a value it would take (33) runs a society.
    for (const value of ["0", "33", "-1", "2.5", "abc", "1000"]) {
      const bad = await runCli(["run", "x", "--model", "echo", "--profile", "society", "--max-concurrent-subtasks", value]);
      expect(bad.status, value).toBe(2);
      expect(bad.stderr).toContain(`--max-concurrent-subtasks expects a whole number from 1 to 32, got "${value}"`);
      expect(bad.stderr).not.toContain("[agent-harness] profile=");
    }
    // 32, the cap, is taken: the CLI goes on to build the agent, which stops here on the unknown model vendor.
    const taken = await runCli(["run", "x", "--model", "nosuch:foo", "--profile", "society", "--max-concurrent-subtasks", "32"]);
    expect(taken.status).toBe(1);
    expect(taken.stderr).toContain("Unknown model vendor 'nosuch'");
  }, 180_000);

  it("--society-integrator takes rewrite or verifier-only on a society profile, else exit 2 before the agent is built", async () => {
    const solo = await runCli(["run", "x", "--model", "echo", "--society-integrator", "rewrite"]);
    expect(solo.status, solo.stderr).toBe(2);
    expect(solo.stderr).toContain('--society-integrator needs a society profile (--profile society); "full" runs no society');
    expect(solo.stderr).not.toContain("[agent-harness] profile=");
    for (const value of ["sideways", "Rewrite", "verifier"]) {
      const bad = await runCli(["run", "x", "--model", "echo", "--profile", "society", "--society-integrator", value]);
      expect(bad.status, value).toBe(2);
      expect(bad.stderr).toContain(`--society-integrator expects rewrite or verifier-only, got "${value}"`);
      expect(bad.stderr).not.toContain("[agent-harness] profile=");
    }
    // Each value is taken, with --max-concurrent-subtasks too: the CLI goes on to build the agent, which stops on the unknown vendor.
    for (const value of ["rewrite", "verifier-only"]) {
      const taken = await runCli(["run", "x", "--model", "nosuch:foo", "--profile", "society", "--max-concurrent-subtasks", "2", "--society-integrator", value]);
      expect(taken.status, value).toBe(1);
      expect(taken.stderr).toContain("Unknown model vendor 'nosuch'");
    }
    const usage = await runCli(["run"]);
    expect(usage.stderr).toContain("[--society-integrator rewrite|verifier-only]");
  }, 240_000);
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

describe("agent-harness bench run -> report artifacts", () => {
  it("--tasks/--trials select exactly those attempts and write attempts, run.json, scorecard and report", async () => {
    const out = work("tasks");
    try {
      const r = await runCli(["bench", "run", "smoke", "--model", "echo", "--tasks", "answer-pong", "--trials", "3", "--out", out]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe(`smoke: 3/3 passed · report at ${join(out, "report.md")}\n`);
      const attempts = readFileSync(join(out, "attempts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(attempts.map((a) => [a.taskId, a.trialIndex])).toEqual([["answer-pong", 0], ["answer-pong", 1], ["answer-pong", 2]]);
      expect(attempts.map((a) => a.result.surfaceParityAttestation.facts.maxTurns)).toEqual([
        { known: true, value: 10_000 },
        { known: true, value: 10_000 },
        { known: true, value: 10_000 }
      ]);
      const card = JSON.parse(readFileSync(join(out, "scorecard.json"), "utf8"));
      expect(card.rollup).toMatchObject({ benchId: "smoke", tasks: 1, trials: 3, passed: 3, passRate: 1 });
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
      expect(r.stderr).toContain("single-weather t0: fail (expected exactly 1 call(s), recorded 0)");
      expect(r.stderr).toContain("no-tool-arithmetic t0: PASS");
      const failures = JSON.parse(readFileSync(join(out, "failure-patterns.json"), "utf8"));
      expect(failures).toMatchObject({ attempts: 5, passed: 1, failures: 4 });
      expect(failures.categories[0].count).toBeGreaterThan(0);
      const gated = await runCli(["bench", "run", "toolcall", "--model", "echo", "--out", out, "--min-pass", "5"]);
      expect(gated.status).toBe(1);
      expect(gated.stderr).toContain("1 passed, below --min-pass 5");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 180_000);

  it("coding-local under echo fails the exec grader and is attributed gave_up_early", async () => {
    const out = work("dataset");
    try {
      const r = await runCli(["bench", "run", "coding-local", "--model", "echo", "--limit", "1", "--out", out]);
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
      expect((await runCli(["bench", "run", "smoke", "--model", "echo", "--limit", "1", "--out", out])).status).toBe(0);
      for (const f of ["scorecard.json", "failure-patterns.json", "report.md"]) rmSync(join(out, f));
      const r = await runCli(["bench", "report", out]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe(`${join(out, "report.md")}\n`);
      for (const f of ["scorecard.json", "failure-patterns.json", "report.md"]) expect(existsSync(join(out, f)), f).toBe(true);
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
