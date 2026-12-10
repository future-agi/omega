import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// cli.ts runs main() at import and exits the process, so it is driven as a child process through
// tsx's import hook (the sources are `.js`-specifier TypeScript that plain `node` cannot load).
const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

// Async on purpose: a blocking spawnSync starves vitest's worker RPC for the child's whole runtime and
// raised an unhandled "Timeout calling onTaskUpdate" that failed full-suite runs under load.
function runCli(args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, ...args], { cwd: PACKAGE_ROOT });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
  });
}

describe("agent-harness CLI help", () => {
  for (const flag of ["--help", "-h", "help"]) {
    it(`\`agent-harness ${flag}\` prints usage on stdout and exits 0`, async () => {
      const result = await runCli([flag]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("usage: agent-harness <models|run|bench>");
      expect(result.stderr).not.toContain("usage:");
    }, 60_000);
  }

  it("still treats an unknown command as a usage error (stderr, exit 2)", async () => {
    const result = await runCli(["no-such-command"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage: agent-harness <models|run|bench>");
    expect(result.stdout).toBe("");
  }, 60_000);
});

describe("agent-harness bench run exit code", () => {
  const out = (name: string): string => mkdtempSync(join(tmpdir(), `agent-harness-bench-${name}-`));

  it("exits 0 whatever the score without --min-pass (unchanged)", async () => {
    const dir = out("default");
    try {
      const result = await runCli(["bench", "run", "smoke", "--model", "echo", "--limit", "2", "--out", dir]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("smoke: 2/2 passed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("exits 1 when fewer attempts pass than --min-pass, and 0 when enough do", async () => {
    const dir = out("min-pass");
    try {
      const below = await runCli(["bench", "run", "smoke", "--model", "echo", "--limit", "2", "--out", dir, "--min-pass", "3"]);
      expect(below.status, below.stderr).toBe(1);
      expect(below.stderr).toContain("2 passed, below --min-pass 3");
      const enough = await runCli(["bench", "run", "smoke", "--model", "echo", "--limit", "2", "--out", dir, "--min-pass", "2"]);
      expect(enough.status, enough.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("fails a --min-pass gate when the bench was skipped for a missing host requirement", async () => {
    const dir = out("skipped");
    try {
      const missing = join(dir, "no-such-tb2-dataset");
      const gated = await runCli(["bench", "run", "tb2", "--model", "echo", "--dataset", missing, "--out", dir, "--min-pass", "0"]);
      expect(gated.status, gated.stderr).toBe(1);
      expect(gated.stderr).toMatch(/tb2: 1 task\(s\) skipped for host or infrastructure reasons \(tb2: missing host requirement: [a-z, ]*dataset\)/);
      // Without --min-pass the exit code is unchanged: the skip is reported, not failed.
      const plain = await runCli(["bench", "run", "tb2", "--model", "echo", "--dataset", missing, "--out", dir]);
      expect(plain.status, plain.stderr).toBe(0);
      expect(plain.stdout).toContain("tb2: 0/0 passed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses a --min-pass that is not a non-negative integer", async () => {
    const result = await runCli(["bench", "run", "smoke", "--model", "echo", "--limit", "1", "--min-pass", "lots"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--min-pass must be a non-negative integer");
  }, 60_000);
});

describe("agent-harness bench run: the society on record", () => {
  // tb2 with a dataset that does not exist is skipped before any agent runs, and run.json is still written.
  async function societyOnRecord(dir: string, args: readonly string[]): Promise<unknown> {
    const result = await runCli(["bench", "run", "tb2", "--model", "echo", "--dataset", join(dir, "no-such-tb2-dataset"), "--out", dir, ...args]);
    expect(result.status, result.stderr).toBe(0);
    return (JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as { config: { society?: unknown } }).config.society;
  }

  it("writes how many members may work at the same time into run.json, 3 from the society profile when the flag is unset", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-harness-bench-society-"));
    try {
      const flat = { mechanism: "harness-orchestrated/v1", mode: "flat", maxPeerRounds: null };
      // Three at a time integrate verifier-only by default, and the record says so.
      expect(await societyOnRecord(join(root, "three"), ["--profile", "society", "--max-concurrent-subtasks", "3"]))
        .toEqual({ ...flat, maxConcurrentSubtasks: 3, maxConcurrentSubtasksSource: "profile", integratorMode: "verifier-only" });
      // The flag still sets the width over the profile's 3: 1 runs the members one after another.
      expect(await societyOnRecord(join(root, "one"), ["--profile", "society", "--max-concurrent-subtasks", "1"]))
        .toEqual({ ...flat, maxConcurrentSubtasks: 1, maxConcurrentSubtasksSource: "profile" });
      // Without the flag, the record says the width the society profile sets, 3, and that the profile set it.
      expect(await societyOnRecord(join(root, "unset"), ["--profile", "society"]))
        .toEqual({ ...flat, maxConcurrentSubtasks: 3, maxConcurrentSubtasksSource: "profile", integratorMode: "verifier-only" });
      // A profile with no society states none, so its run.json is as it was.
      expect(await societyOnRecord(join(root, "solo"), [])).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
