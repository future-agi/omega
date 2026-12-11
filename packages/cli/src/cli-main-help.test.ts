import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * HELP SPELLINGS THAT USED TO MISS (F-102 / CLI-AL-15, CLI-AL-16).
 *
 * `omega -h` was an unknown command although `-h` means help for every subcommand; and
 * `omega blueprint <sub> --help` and `omega contract help` read the help word as the file argument
 * and died with ENOENT on a file named `--help` / `help`. Each case runs in an empty working
 * directory, so a file lookup would fail loudly instead of finding something by accident.
 */
describe("help spellings the CLI answers (F-102)", { timeout: 20_000 }, () => {
  let tmp: string;
  let previousCwd: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-help-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("omega -h prints the same help as omega --help", async () => {
    const short = await runCli(["-h"]);
    const long = await runCli(["--help"]);
    expect(short.stderr).toBe("");
    expect(short.code ?? 0).toBe(0);
    expect(short.stdout).toBe(long.stdout);
    expect(short.stdout).toContain("omega help --all");
  });

  // `omega help --all` lists the synopsis (help-public.ts: `omega dev [options]`); `omega help --internal` is an alias
  // of it. The every-flag line is the family page's, and it must say exactly what `omega dev --help` says.
  it("omega dev --help prints the usage the reference slices from, and help --all lists the synopsis (so it never goes stale)", async () => {
    const { studioDevUsage } = await import("./dev/dev-command.js");
    const lines = (await runCli(["dev", "--help"])).stdout.split("\n").filter((line) => line.trim().startsWith("omega dev ["));
    expect(lines.map((line) => line.trim())).toEqual([studioDevUsage()]);
    expect(lines[0]).not.toMatch(/--store \S*\.json/);
    expect((await runCli(["help", "--all"])).stdout).toMatch(/^ {2}omega dev \[options\]$/m);
  });

  it("omega help --internal describes stored skills", async () => {
    const result = await runCli(["help", "--internal"]);
    expect(result.stderr).toBe("");
    expect(result.code ?? 0).toBe(0);
    expect(result.stdout).toContain(
      "Every skill this install can see: capability-pack skills, stored skills, and the project's own. Absent sources are named."
    );
  });

  it("omega delegated-work --help describes stored records and candidate policy checks", async () => {
    // These sentences are printed by the delegated-work family's own help (printDelegatedWorkHelp), not by `omega help --internal`.
    const result = await runCli(["delegated-work", "--help"]);
    expect(result.stderr).toBe("");
    expect(result.code ?? 0).toBe(0);
    expect(result.stdout).toContain(
      "dispatch-run is the local one-command proof loop: it dispatches the plan, drains queued worker deliveries through a governed command, adapter, or the native no-UI code-worker with --native-code-worker, supports per-worker adapter routes with --worker-adapter worker=adapterRecordId, can read stored team-optimization profiles or memories for adapter routing/concurrency hints, can execute worker lanes concurrently with --parallel or bounded --concurrency N, writes delegated-work session receipts, saves an omega-delegated-work-dispatch-run/v0 receipt, and returns an aggregate mailbox/record summary. In native code-worker mode, manager dispatch metrics count the originally assigned deliveries while mailboxTranscriptSummary keeps the worker's appended task/result transcript deliveries visible."
    );
    expect(result.stdout).toContain(
      "responder-policy-optimization-memory materializes a local or hosted omega-interactive-worker-responder-policy-optimization/v0 profile into procedural memory and reports the memory record ID, creation status, and profile record ID."
    );
    expect(result.stdout).toContain(
      "dispatch-plan saves the normalized omega-delegated-work-dispatch-plan/v0 manager artifact, opens or reuses an omega-agent-mailbox session, and appends plan workItems/items/tasks as typed worker deliveries for local or hosted worker daemons. It fails closed when workItems declare overlapping worktreeScope.writeScope paths with blocking conflict policy; pass --allow-worktree-scope-conflicts only for intentional serialized integration. It can stamp worker adapter routes from explicit --worker-adapter flags, ready --worker-runtime-admission records, auto-selected ready/control-ready admissions, or explicitly selected stored team-optimization profiles, with the assigned backend and admission lineage recorded in delivery metadata for mailbox-run. dispatch-run uses the same route stamping before executing workers locally, so --worker-runtime-admission-auto works for one-command local proof loops too."
    );
    expect(result.stdout).toContain(
      "worker-pool-eval-compare compares a baseline worker-pool eval against a candidate eval. With --check, it exits 1 for status regressed, or for status other than improved when --require-improvement is set."
    );
    expect(result.stdout).toContain(
      "team-optimization-memory materializes an omega-delegated-work-team-optimization/v0 profile into procedural memory and reports the stored record. Local --check exits 1 for a quarantined result or a legacy ACTIVE record. --team-optimization-memory selects records subject to the readiness check; --include-quarantined or an explicit non-ready --team-optimization-status overrides that check. Add --promotion-compare to require a worker-pool eval comparison with status improved before writing memory."
    );
    expect(result.stdout).toContain(
      "worker-pool supervises multiple mailbox-run lanes against one session, can infer delivery-assigned adapters through a shared adapter store, can read an explicitly selected stored team-optimization profile/memory for worker adapter routing plus concurrency/retry hints, can route lanes through ready worker-runtime admission records with --worker-runtime-admission worker=admissionRecordId or self-assemble lanes with --worker-runtime-admission-auto, runs lanes sequentially or in bounded parallel, can append child retry deliveries for failed or blocked lanes with --retry-failed --max-retries N, and saves an omega-delegated-worker-supervisor-pool/v0 receipt for health, evidence, admission lineage, and release gates."
    );
  });

  // Repair 2 (C): the init row shows init's real synopsis ([dir], not <name>) and what it writes, with its description
  // in the same column as every other row (index 41, where the omega run --spec row's description starts).
  it("omega --help lists omega init [dir] as scaffolding an agent project, in the shared description column", async () => {
    const help = (await runCli(["--help"])).stdout;
    const lines = help.split("\n");
    const runRow = lines.find((line) => line.startsWith("  omega run --spec "));
    expect(runRow).toBeDefined();
    const runColumn = runRow!.indexOf("  run an agent spec") + 2;
    expect(runRow!.slice(runColumn)).toBe("run an agent spec");
    expect(runColumn).toBe(41);
    const description = "scaffold an agent project (spec, workflow, eval)";
    const initRow = `${"  omega init [dir]".padEnd(runColumn)}${description}`;
    expect(lines).toContain(initRow);
    expect(initRow.indexOf(description)).toBe(runColumn);
    expect(help).not.toContain("scaffold a new agent spec");
    expect(help).not.toContain("omega init <name>");
  });

  it("every docs path the top-level help names exists in the repository", async () => {
    const help = (await runCli(["--help"])).stdout;
    const docsLine = help.split("\n").find((line) => line.startsWith("Docs:"));
    expect(docsLine).toBeDefined();
    const paths = docsLine!.replace(/^Docs:\s*/, "").split("·").map((entry) => entry.trim()).filter(Boolean);
    expect(paths.length).toBeGreaterThan(0);
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    for (const docPath of paths) {
      if (docPath.startsWith("https://")) {
        // Published docs links use the unified site: /docs/omega/<path>, never the legacy *.html form.
        expect(docPath, docPath).toMatch(/^https:\/\/docs\.futureagi\.com\/docs\/omega(?:\/[a-z0-9\-/]+)?$/u);
        continue;
      }
      expect(existsSync(path.join(repoRoot, docPath)), docPath).toBe(true);
    }
  });

  it.each([
    [["blueprint", "validate", "--help"]],
    [["blueprint", "validate", "-h"]],
    [["blueprint", "validate", "help"]],
    [["blueprint", "compile", "--help"]],
    [["blueprint", "from-spec", "--help"]],
    [["blueprint", "-h"]]
  ])("omega %j prints blueprint help and opens no file", async (argv) => {
    const result = await runCli(argv);
    expect(result.stderr).toBe("");
    expect(result.code ?? 0).toBe(0);
    expect(result.stdout).toContain("omega blueprint");
    expect(result.stdout).toContain("validate <omega.blueprint.json>");
  });

  it("omega contract help prints contract help and opens no file", async () => {
    const result = await runCli(["contract", "help"]);
    expect(result.stderr).toBe("");
    expect(result.code ?? 0).toBe(0);
    expect(result.stdout).toContain("omega contract --spec omega.agent.json");
  });
});

/**
 * `omega eval --help` NAMED ONLY FOUR OF ITS FLAGS (W-052).
 *
 * evalSpec reads --max-turns and --trace-out, and createProvider reads --provider, --provider-id,
 * --base-url, --model and --api-key-env, but the usage line listed only --spec/--suite/--json/
 * --regression-out. The runtime looks the provider up by the spec's `model`, and chat-completions
 * registers as `omega-gateway` unless --provider-id says otherwise, so the help has to say so too.
 */
describe("omega eval --help names every flag eval reads (W-052)", { timeout: 20_000 }, () => {
  let tmp: string;
  let previousCwd: string;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-eval-help-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    await rm(tmp, { recursive: true, force: true });
  });

  it.each([[["eval", "--help"]]])("omega %j lists the provider, turn and trace flags", async (argv) => {
    const result = await runCli(argv);
    expect(result.stderr).toBe("");
    expect(result.code ?? 0).toBe(0);
    // The run form is the one usage line that starts with --spec; the eval history forms (runs, suites) follow on their own lines.
    const evalLines = result.stdout.split("\n").filter((line) => /^\s*omega eval --spec\s/.test(line));
    expect(evalLines).toHaveLength(1);
    for (const form of ["runs list", "runs get", "runs export", "runs compare", "suites list", "suites get"]) {
      expect(result.stdout.split("\n").some((line) => line.trimStart().startsWith(`omega eval ${form} `))).toBe(true);
    }
    const usage = evalLines[0] ?? "";
    for (const flag of [
      "--spec",
      "--suite",
      "--provider echo|chat-completions|anthropic",
      "--provider-id",
      "--base-url",
      "--model",
      "--api-key-env",
      "--max-turns",
      "--trace-out",
      "--regression-out",
      "--repeats N",
      "--concurrency N",
      "--json"
    ]) {
      expect(usage).toContain(flag);
    }
    expect(result.stdout).toMatch(/pass --provider-id equal to the spec's model/);
  });
});

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      // The bin prints a thrown error and exits 1; mirror that so the assertion names the message.
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}

/**
 * THE STUDIO `omega serve` USAGE LINE, ONCE (lead ruling 438 Q2).
 *
 * The complete reference held the Studio serve line twice (cli-main.ts repeated it where the hosted runtime server's
 * line used to be), so the `omega serve <word> --help` fallback, which prints the
 * complete reference's serve slice, listed it twice. `omega help --all` drops a repeated line, so it is the control.
 */
describe("the Studio omega serve usage line is printed once (lead ruling 438 Q2)", { timeout: 20_000 }, () => {
  let tmp: string;
  let previousCwd: string;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-serve-help-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    await rm(tmp, { recursive: true, force: true });
  });

  /** The indented `omega serve` usage lines of one help output (a page's own `omega serve <word>` title is not indented). */
  // `omega serve token [--file <path>] [--json]` is its own verb's line, not a second Studio serve usage line.
  const serveUsageLines = (stdout: string): string[] => stdout.split("\n").filter((line) => /^\s+omega serve\s(?!token\b)/u.test(line));

  it("omega help --all --internal prints the one omega serve synopsis line, as --all does", async () => {
    const result = await runCli(["help", "--all", "--internal"]);
    expect(result.stderr).toBe("");
    expect(result.code ?? 0).toBe(0);
    expect(serveUsageLines(result.stdout)).toHaveLength(1);
    expect(result.stdout).toBe((await runCli(["help", "--all"])).stdout);
  });

  it("omega serve <word> --help prints the complete reference's serve slice with the Studio usage line once", async () => {
    const result = await runCli(["serve", "start", "--help"]);
    expect(result.stderr).toBe("");
    expect(result.code ?? 0).toBe(0);
    expect(result.stdout).toContain('No separate usage line documents "serve start"; showing "serve".');
    const lines = serveUsageLines(result.stdout);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[--token-file <path> [--create-token-file]]");
  });

  it("control: omega help --all prints one omega serve usage line", async () => {
    const result = await runCli(["help", "--all"]);
    expect(result.stderr).toBe("");
    expect(result.code ?? 0).toBe(0);
    expect(serveUsageLines(result.stdout)).toHaveLength(1);
  });
});
