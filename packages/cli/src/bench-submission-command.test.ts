import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createTerminalBenchDashboard,
  createTerminalBenchOfficialGateResultForPolicyPreset,
  createTerminalBenchOfficialRunManifestForPolicyPreset,
  importTerminalBenchOfficialRunEvidence,
  listTerminalBenchPolicyPresets,
  terminalBenchBridgeVerificationCommandSha256
} from "@omega/bench";
import {
  benchSubmissionPackageCommand,
  benchSubmissionRemoteCommand,
  benchSubmissionRemoteExecuteCommand,
  benchSubmissionTransportCommand,
  benchSubmissionTransportExecuteCommand
} from "./bench-submission-command.js";
import { benchOfficialGateCommand } from "./bench-official-command.js";

describe("bench submission CLI commands", () => {
  it("creates package, local transport, and remote dry-run proof receipts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-submission-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const fixture = await createOfficialEvidenceFixture(tmp);
      const packagePath = path.join(tmp, "submission-package.json");
      const materializationPath = path.join(tmp, "materialization.json");
      const materializedRoot = path.join(tmp, "materialized");
      const packageResult = await captureJson(writes, () => benchSubmissionPackageCommand([
        "--evidence",
        fixture.evidencePath,
        "--manifest",
        fixture.manifestPath,
        "--gate-result",
        fixture.gatePath,
        "--dashboard",
        fixture.dashboardPath,
        "--agent-url",
        "https://example.com/omega-terminal-agent",
        "--agent-name",
        "Omega Terminal Agent",
        "--agent-org",
        "Future AGI",
        "--model-name",
        "futureagi/omega-terminal",
        "--model-provider",
        "futureagi",
        "--out",
        packagePath,
        "--materialization-out",
        materializationPath,
        "--materialize",
        "--destination-root",
        materializedRoot,
        "--json"
      ]));
      expect(packageResult.exitCode).toBe(0);
      expect(packageResult.output).toMatchObject({
        out: packagePath,
        materializationOut: materializationPath,
        package: {
          status: "ready",
          official: {
            evidenceId: fixture.evidenceId,
            bridgeVerification: {
              passed: 5,
              failed: 0,
              missing: 0
            }
          }
        },
        materialization: {
          status: "materialized"
        }
      });

      expect(JSON.parse(await readFile(materializationPath, "utf8"))).toMatchObject({
        status: "materialized",
        packageId: packageResult.output.package.id
      });
      expect(JSON.parse(await readFile(packagePath, "utf8"))).toMatchObject({
        status: "ready",
        official: {
          bridgeVerification: {
            passed: 5,
            failed: 0,
            missing: 0
          }
        },
        submissionPath: "submissions/terminal-bench/2.0/omega-terminal-agent__futureagi-omega-terminal"
      });

      writes.length = 0;
      const humanPackageExit = await benchSubmissionPackageCommand([
        "--evidence",
        fixture.evidencePath,
        "--manifest",
        fixture.manifestPath,
        "--gate-result",
        fixture.gatePath,
        "--dashboard",
        fixture.dashboardPath,
        "--agent-url",
        "https://example.com/omega-terminal-agent",
        "--model-name",
        "futureagi/omega-terminal"
      ]);
      expect(humanPackageExit).toBe(0);
      expect(writes.join("")).toContain("Bridge verification: 5 passed, 0 failed, 0 missing");

      const transportPath = path.join(tmp, "transport.json");
      const transportResult = await captureJson(writes, () => benchSubmissionTransportCommand([
        "--package",
        packagePath,
        "--materialization",
        materializationPath,
        "--repo-path",
        path.join(tmp, "leaderboard-repo"),
        "--branch-name",
        "omega/leaderboard-proof",
        "--out",
        transportPath,
        "--json"
      ]));
      expect(transportResult.exitCode).toBe(0);
      expect(transportResult.output).toMatchObject({
        out: transportPath,
        plan: {
          status: "ready",
          kind: "git_pr",
          branchName: "omega/leaderboard-proof"
        },
        summary: {
          commandCount: 9
        }
      });

      const transportExecuteResult = await captureJson(writes, () => benchSubmissionTransportExecuteCommand([
        "--plan",
        transportPath,
        "--json"
      ]));
      expect(transportExecuteResult.exitCode).toBe(0);
      expect(transportExecuteResult.output.execution).toMatchObject({
        status: "planned",
        execute: false
      });
      expect(transportExecuteResult.output.summary.skippedCommands).toBe(9);

      const publicRoot = path.join(tmp, "public-materialized");
      const publicPackageResult = await captureJson(writes, () => benchSubmissionPackageCommand([
        "--evidence",
        fixture.evidencePath,
        "--manifest",
        fixture.manifestPath,
        "--gate-result",
        fixture.gatePath,
        "--dashboard",
        fixture.dashboardPath,
        "--agent-url",
        "https://example.com/omega-terminal-agent",
        "--model-name",
        "futureagi/omega-terminal",
        "--materialize",
        "--public-required-only",
        "--destination-root",
        publicRoot,
        "--json"
      ]));
      expect(publicPackageResult.exitCode).toBe(0);
      expect(publicPackageResult.output.materialization.status).toBe("materialized");
      const publicMaterializationPath = path.join(tmp, "public-materialization.json");
      await writeFile(publicMaterializationPath, `${JSON.stringify(publicPackageResult.output.materialization, null, 2)}\n`, "utf8");

      const remotePath = path.join(tmp, "remote.json");
      const remoteResult = await captureJson(writes, () => benchSubmissionRemoteCommand([
        "--package",
        packagePath,
        "--materialization",
        publicMaterializationPath,
        "--repository-id",
        "example/terminal-bench-2-leaderboard",
        "--allow-repository-id",
        "example/terminal-bench-2-leaderboard",
        "--out",
        remotePath,
        "--json"
      ]));
      expect(remoteResult.exitCode).toBe(0);
      expect(remoteResult.output).toMatchObject({
        out: remotePath,
        plan: {
          status: "ready",
          kind: "hub_cli_pr",
          repositoryId: "example/terminal-bench-2-leaderboard"
        },
        summary: {
          commandCount: 1
        }
      });
      expect(JSON.stringify(remoteResult.output.plan.commands)).not.toContain("HF_TOKEN=");

      const remoteExecuteResult = await captureJson(writes, () => benchSubmissionRemoteExecuteCommand([
        "--plan",
        remotePath,
        "--json"
      ]));
      expect(remoteExecuteResult.exitCode).toBe(0);
      expect(remoteExecuteResult.output.execution).toMatchObject({
        status: "planned",
        execute: false,
        allowRemote: false
      });
      expect(remoteExecuteResult.output.summary.skippedCommands).toBe(1);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes the transport plan with REAL git: dry-run touches nothing, the plan clones, commits and withholds the push without --allow-push, and --allow-push lands the branch on the remote", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-submission-git-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: tmp } });
    // The transport spawns its own git, not the helper above. Give BOTH paths a
    // fixture identity; a contributor's global identity/signing config is not a prerequisite.
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(tmp, "gitconfig"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_AUTHOR_NAME", "Submission Fixture");
    vi.stubEnv("GIT_AUTHOR_EMAIL", "submission@example.com");
    vi.stubEnv("GIT_COMMITTER_NAME", "Submission Fixture");
    vi.stubEnv("GIT_COMMITTER_EMAIL", "submission@example.com");
    try {
      const fixture = await createOfficialEvidenceFixture(tmp);
      const remote = path.join(tmp, "remote.git");
      git(tmp, "init", "--bare", "-b", "main", remote);
      const seed = path.join(tmp, "seed");
      await mkdir(seed, { recursive: true });
      git(seed, "init", "-b", "main");
      await writeFile(path.join(seed, "README.md"), "leaderboard\n");
      git(seed, "add", "-A");
      git(seed, "commit", "-m", "seed");
      git(seed, "remote", "add", "origin", remote);
      git(seed, "push", "origin", "main");
      const repo = path.join(tmp, "leaderboard-repo");

      const packagePath = path.join(tmp, "pkg.json");
      const materializationPath = path.join(tmp, "mat.json");
      const pkg = await captureJson(writes, () => benchSubmissionPackageCommand([
        "--evidence", fixture.evidencePath, "--manifest", fixture.manifestPath, "--gate-result", fixture.gatePath, "--dashboard", fixture.dashboardPath,
        "--agent-url", "https://example.com/omega-terminal-agent", "--model-name", "futureagi/omega-terminal",
        "--out", packagePath, "--materialization-out", materializationPath, "--materialize", "--destination-root", path.join(tmp, "materialized"), "--json"
      ]));
      expect(pkg.exitCode).toBe(0);
      const planPath = path.join(tmp, "transport.json");
      const planned = await captureJson(writes, () => benchSubmissionTransportCommand([
        "--package", packagePath, "--materialization", materializationPath, "--repo-url", remote, "--repo-path", repo,
        "--remote", "origin", "--base-branch", "main", "--branch-name", "omega/real-git", "--commit-message", "Add omega submission", "--out", planPath, "--json"
      ]));
      expect(planned.exitCode).toBe(0);
      const commandIds: string[] = planned.output.plan.commands.map((c: { id: string }) => c.id);
      expect(commandIds.length).toBe(9);

      // 1. dry run (no --execute): every command skipped, repo and remote untouched.
      const dry = await captureJson(writes, () => benchSubmissionTransportExecuteCommand(["--plan", planPath, "--json"]));
      expect(dry.exitCode).toBe(0);
      expect(existsSync(repo), "a dry run must not even clone").toBe(false);

      // 2. --execute WITHOUT --allow-push: the local work really happens, the push is withheld.
      writes.length = 0;
      process.exitCode = undefined;
      const local = await benchSubmissionTransportExecuteCommand(["--plan", planPath, "--execute", "--continue-on-failure", "--out", path.join(tmp, "exec1.json")]);
      const localText = writes.join("");
      expect(localText).toContain("Execute: yes");
      expect(localText).toContain("Push allowed: no");
      expect(localText).toMatch(/- \S*push\S*: skipped=/);
      expect(git(remote, "branch", "--list", "omega/real-git").trim()).toBe("");
      const localBranch = git(repo, "branch", "--list", "omega/real-git").trim();
      expect(localBranch).toContain("omega/real-git");
      expect(git(repo, "log", "-1", "--format=%s", "omega/real-git").trim()).toBe("Add omega submission");
      expect(git(repo, "log", "-1", "--format=%an <%ae>", "omega/real-git").trim()).toBe("Submission Fixture <submission@example.com>");
      expect(git(repo, "show", "--name-only", "--format=", "omega/real-git")).toContain("submissions/terminal-bench/2.0/");
      expect(local, localText).toBe(0);
      process.exitCode = undefined;

      // 2b. a fresh clone with --allow-push: the branch really lands on the remote, with the submission files.
      const repo2 = path.join(tmp, "leaderboard-repo-2");
      const pushPlanPath = path.join(tmp, "transport-push.json");
      const pushPlanned = await captureJson(writes, () => benchSubmissionTransportCommand([
        "--package", packagePath, "--materialization", materializationPath, "--repo-url", remote, "--repo-path", repo2,
        "--remote", "origin", "--base-branch", "main", "--branch-name", "omega/pushed", "--out", pushPlanPath, "--json"
      ]));
      expect(pushPlanned.exitCode).toBe(0);
      writes.length = 0;
      const pushed = await benchSubmissionTransportExecuteCommand(["--plan", pushPlanPath, "--execute", "--allow-push", "--out", path.join(tmp, "exec2.json")]);
      expect(writes.join("")).toContain("Push allowed: yes");
      expect(pushed, writes.join("")).toBe(0);
      expect(git(remote, "branch", "--list", "omega/pushed").trim()).toContain("omega/pushed");
      expect(git(remote, "show", "--name-only", "--format=", "omega/pushed")).toContain("submissions/terminal-bench/2.0/");
      expect(JSON.parse(await readFile(path.join(tmp, "exec2.json"), "utf8")).status).toBe("completed");
      process.exitCode = undefined;

      // 3. a command that cannot succeed is reported failed with a non-zero exit, and the receipt says so.
      const brokenPlan = JSON.parse(await readFile(planPath, "utf8"));
      brokenPlan.commands[0].command = ["git", "definitely-not-a-git-subcommand"];
      const brokenPath = path.join(tmp, "broken.json");
      await writeFile(brokenPath, JSON.stringify(brokenPlan));
      writes.length = 0;
      const failedExit = await benchSubmissionTransportExecuteCommand(["--plan", brokenPath, "--execute", "--json"]);
      expect(failedExit).toBe(1);
      expect(JSON.parse(writes.join("")).execution.status).toMatch(/failed|blocked/);
      process.exitCode = undefined;

      // 3b. the receipt has a command's text whole when its bytes arrive one at a time.
      const bytes = Buffer.from("Zürich 咖啡 🏢").toString("hex");
      brokenPlan.commands[0].command = [process.execPath, "-e", `const bytes=Buffer.from("${bytes}","hex");let i=0;const timer=setInterval(()=>{if(i===bytes.length)return clearInterval(timer);const piece=bytes.subarray(i,++i);process.stdout.write(piece);process.stderr.write(piece)},5);`];
      await writeFile(brokenPath, JSON.stringify(brokenPlan));
      writes.length = 0;
      await benchSubmissionTransportExecuteCommand(["--plan", brokenPath, "--execute", "--json"]);
      expect(JSON.parse(writes.join("")).execution.commandResults[0]).toMatchObject({ stdout: "Zürich 咖啡 🏢", stderr: "Zürich 咖啡 🏢" });
      process.exitCode = undefined;

      // 4. unknown plan file shape is refused.
      await writeFile(path.join(tmp, "junk.json"), JSON.stringify({ not: "a plan" }));
      await expect(benchSubmissionTransportExecuteCommand(["--plan", path.join(tmp, "junk.json")])).rejects.toThrow();
      await expect(benchSubmissionTransportExecuteCommand([])).rejects.toThrow("Usage: omega bench submission-transport-execute");
    } finally {
      vi.unstubAllEnvs();
      process.exitCode = undefined;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  it("official-gate carries the verdict in its exit code in BOTH output modes (a failed gate must not exit 0)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-gate-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write);
    try {
      const fixture = await createOfficialEvidenceFixture(tmp);
      const lenient = ["--min-accuracy", "0", "--min-resolved-trials", "1", "--max-unresolved-trials", "99", "--allowed-run-kind", "public-subset", "--allowed-run-kind", "leaderboard", "--allowed-run-kind", "local-dataset", "--allowed-run-kind", "custom"];
      const impossible = ["--min-accuracy", "1", "--min-resolved-trials", "99999"];
      writes.length = 0;
      const failedText = await benchOfficialGateCommand([fixture.evidencePath, ...impossible]);
      expect(writes.join("")).toContain("Terminal-Bench official gate: failed");
      expect(failedText).toBe(1);
      writes.length = 0;
      const failedJson = await benchOfficialGateCommand([fixture.evidencePath, ...impossible, "--json"]);
      expect(JSON.parse(writes.join("")).gate.passed).toBe(false);
      expect(failedJson).toBe(1);
      writes.length = 0;
      const passedJson = await benchOfficialGateCommand([fixture.evidencePath, ...lenient, "--json"]);
      const gate = JSON.parse(writes.join("")).gate;
      expect(gate.passed, JSON.stringify(gate.reasons)).toBe(true);
      expect(passedJson).toBe(0);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("returns a non-zero result for blocked remote submission plans", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-submission-blocked-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      const fixture = await createOfficialEvidenceFixture(tmp);
      const packagePath = path.join(tmp, "submission-package.json");
      const packageResult = await captureJson(writes, () => benchSubmissionPackageCommand([
        "--evidence",
        fixture.evidencePath,
        "--manifest",
        fixture.manifestPath,
        "--gate-result",
        fixture.gatePath,
        "--dashboard",
        fixture.dashboardPath,
        "--agent-url",
        "https://example.com/omega-terminal-agent",
        "--model-name",
        "futureagi/omega-terminal",
        "--out",
        packagePath,
        "--materialize",
        "--public-required-only",
        "--destination-root",
        path.join(tmp, "public"),
        "--json"
      ]));
      const materializationPath = path.join(tmp, "materialization.json");
      await writeFile(materializationPath, `${JSON.stringify(packageResult.output.materialization, null, 2)}\n`, "utf8");

      const blocked = await captureJson(writes, () => benchSubmissionRemoteCommand([
        "--package",
        packagePath,
        "--materialization",
        materializationPath,
        "--repository-id",
        "example/unreviewed-target",
        "--json"
      ]));
      expect(blocked.exitCode).toBe(1);
      expect(process.exitCode).toBe(1);
      expect(blocked.output.plan).toMatchObject({
        status: "blocked",
        repositoryId: "example/unreviewed-target"
      });
      expect(blocked.output.plan.findings.map((finding: any) => finding.message)).toContain("Remote submission repository is not allow-listed: example/unreviewed-target.");
    } finally {
      process.exitCode = previousExitCode;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("returns a non-zero result for packages with incomplete bridge verification", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-submission-missing-bridge-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, false);
      const packageResult = await captureJson(writes, () => benchSubmissionPackageCommand([
        "--evidence",
        fixture.evidencePath,
        "--manifest",
        fixture.manifestPath,
        "--gate-result",
        fixture.gatePath,
        "--dashboard",
        fixture.dashboardPath,
        "--agent-url",
        "https://example.com/omega-terminal-agent",
        "--model-name",
        "futureagi/omega-terminal",
        "--json"
      ]));

      expect(packageResult.exitCode).toBe(1);
      expect(process.exitCode).toBe(1);
      expect(packageResult.output.package).toMatchObject({
        status: "blocked",
        official: {
          bridgeVerification: {
            passed: 0,
            failed: 0,
            missing: 5
          }
        }
      });
      expect(packageResult.output.package.findings.map((finding: any) => finding.message)).toContain("Official evidence bridge verification is incomplete: passed=0 failed=0 missing=5.");
      expect(packageResult.output.package.findings.map((finding: any) => finding.message)).toContain("Omega dashboard is not ready: attention_required.");
    } finally {
      process.exitCode = previousExitCode;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("returns a non-zero result for collapsed pass@5 attempt strategies", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-submission-collapsed-strategy-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      const fixture = await createOfficialEvidenceFixture(tmp, true, Array(5).fill("baseline-repair"));
      const packageResult = await captureJson(writes, () => benchSubmissionPackageCommand([
        "--evidence",
        fixture.evidencePath,
        "--manifest",
        fixture.manifestPath,
        "--gate-result",
        fixture.gatePath,
        "--dashboard",
        fixture.dashboardPath,
        "--agent-url",
        "https://example.com/omega-terminal-agent",
        "--model-name",
        "futureagi/omega-terminal",
        "--json"
      ]));

      expect(packageResult.exitCode).toBe(1);
      expect(process.exitCode).toBe(1);
      expect(packageResult.output.package.status).toBe("blocked");
      expect(packageResult.output.package.findings.map((finding: any) => finding.message)).toContain("Official evidence pass@5 attempt-strategy diversity is incomplete: diverse_tasks=0 collapsed_tasks=1 missing_trials=0.");
    } finally {
      process.exitCode = previousExitCode;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("returns a non-zero result for not-ready or invalid dashboard artifacts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-submission-dashboard-blocked-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      const fixture = await createOfficialEvidenceFixture(tmp);
      const dashboard = JSON.parse(await readFile(fixture.dashboardPath, "utf8")) as Record<string, unknown>;
      const attentionDashboardPath = path.join(tmp, "dashboard-attention.json");
      await writeFile(attentionDashboardPath, `${JSON.stringify({
        ...dashboard,
        status: "attention_required",
        reasons: ["manual review required before leaderboard submission"]
      }, null, 2)}\n`, "utf8");

      const notReadyPackage = await captureJson(writes, () => benchSubmissionPackageCommand([
        "--evidence",
        fixture.evidencePath,
        "--manifest",
        fixture.manifestPath,
        "--gate-result",
        fixture.gatePath,
        "--dashboard",
        attentionDashboardPath,
        "--agent-url",
        "https://example.com/omega-terminal-agent",
        "--model-name",
        "futureagi/omega-terminal",
        "--json"
      ]));
      expect(notReadyPackage.exitCode).toBe(1);
      expect(notReadyPackage.output.package.status).toBe("blocked");
      expect(notReadyPackage.output.package.findings.map((finding: any) => finding.message)).toContain("Omega dashboard is not ready: attention_required.");

      process.exitCode = undefined;
      const invalidDashboardPath = path.join(tmp, "dashboard-invalid.json");
      await writeFile(invalidDashboardPath, `${JSON.stringify({ status: "ready" }, null, 2)}\n`, "utf8");
      const invalidPackage = await captureJson(writes, () => benchSubmissionPackageCommand([
        "--evidence",
        fixture.evidencePath,
        "--manifest",
        fixture.manifestPath,
        "--gate-result",
        fixture.gatePath,
        "--dashboard",
        invalidDashboardPath,
        "--agent-url",
        "https://example.com/omega-terminal-agent",
        "--model-name",
        "futureagi/omega-terminal",
        "--json"
      ]));
      expect(invalidPackage.exitCode).toBe(1);
      expect(invalidPackage.output.package.status).toBe("blocked");
      expect(invalidPackage.output.package.findings.some((finding: any) =>
        String(finding.message).startsWith("Attached Omega dashboard artifact is invalid:")
      )).toBe(true);
    } finally {
      process.exitCode = previousExitCode;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function captureJson(
  writes: string[],
  action: () => Promise<number>
): Promise<{ readonly exitCode: number; readonly output: any }> {
  writes.length = 0;
  const exitCode = await action();
  return {
    exitCode,
    output: JSON.parse(writes.join("")) as any
  };
}

const defaultAttemptStrategies = [
  "baseline-repair",
  "test-first",
  "spec-audit",
  "dependency-scout",
  "adversarial-verifier"
];

async function createOfficialEvidenceFixture(root: string, includeBridgeProof = true, attemptStrategies = defaultAttemptStrategies): Promise<{
  readonly evidenceId: string;
  readonly evidencePath: string;
  readonly gatePath: string;
  readonly dashboardPath: string;
  readonly manifestPath: string;
}> {
  const runDir = path.join(root, "official-run");
  await mkdir(runDir, { recursive: true });
  const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("leaderboard-strict", {
    agent: "omega-terminal-agent",
    model: "futureagi/omega-terminal",
    outputPath: runDir,
    runId: "leaderboard-proof",
    nAttempts: 5
  });
  const trials = Array.from({ length: 5 }, (_, index) => ({
    task_id: "task-a",
    trial_name: `trial-${index + 1}`,
    attempt_index: index,
    attempt_strategy: attemptStrategies[index] ?? "baseline-repair",
    instruction: `private instruction ${index + 1}`,
    is_resolved: true,
    failure_mode: "none",
    ...(includeBridgeProof ? {
      agent_result: {
        tool_results: [capturedHarborTerminalExec("bash run-tests.sh")]
      }
    } : {}),
    ...(includeBridgeProof ? { bridge_verification: bridgeVerification("bash run-tests.sh") } : {})
  }));
  await writeFile(
    path.join(runDir, "run_metadata.json"),
    JSON.stringify(
      {
        run_id: "leaderboard-proof",
        dataset_name: "terminal-bench",
        dataset_version: "2.0",
        n_attempts: 5
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(path.join(runDir, "results.json"), JSON.stringify({ results: trials }, null, 2), "utf8");
  for (const trial of trials) {
    const trialDir = path.join(runDir, trial.task_id, trial.trial_name);
    await mkdir(trialDir, { recursive: true });
    await writeFile(path.join(trialDir, "result.json"), JSON.stringify({ resolved: trial.is_resolved }, null, 2), "utf8");
  }
  const manifestPath = path.join(root, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });
  const evidencePath = path.join(root, "evidence.json");
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2), "utf8");
  const gate = createTerminalBenchOfficialGateResultForPolicyPreset(evidence, "leaderboard-strict");
  const gatePath = path.join(root, "gate.json");
  await writeFile(gatePath, JSON.stringify(gate.evalResult, null, 2), "utf8");
  const dashboard = createTerminalBenchDashboard({
    officialEvidence: [evidence],
    officialGates: [gate],
    policyPresets: listTerminalBenchPolicyPresets()
  });
  const dashboardPath = path.join(root, "dashboard.json");
  await writeFile(dashboardPath, JSON.stringify(dashboard, null, 2), "utf8");
  return {
    evidenceId: evidence.id,
    evidencePath,
    gatePath,
    dashboardPath,
    manifestPath
  };
}

function bridgeVerification(command: string): Record<string, unknown> {
  const observedOutput = "exit code 0 from bash run-tests.sh; official verifier accepted trial output";
  return {
    protocol: "omega-terminal-bench-bridge-verification/v0",
    status: "passed",
    passed: true,
    missingFields: [],
    verificationCommand: command,
    observedOutput,
    assetGrounding: "official task files and public verifier",
    notStubReason: "task-shaped verification ran against supplied files",
    executedCommand: {
      commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
      commandPreview: command,
      cwd: ".",
      exitCode: 0,
      timedOut: false,
      outputPreview: observedOutput
    }
  };
}

function capturedHarborTerminalExec(command: string): Record<string, unknown> {
  const observedOutput = "exit code 0 from bash run-tests.sh; official verifier accepted trial output";
  return {
    name: "terminal.exec",
    ok: true,
    contentPreview: JSON.stringify({
      exitCode: 0,
      timedOut: false,
      stdout: observedOutput,
      stderr: ""
    }),
    terminalExec: {
      commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
      commandPreview: command,
      cwd: ".",
      exitCode: 0,
      timedOut: false
    }
  };
}
