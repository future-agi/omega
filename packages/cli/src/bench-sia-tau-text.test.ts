// SIA + tau-bench CLI commands, the half the --json happy-path tests never reach: human-readable
// printers, exit codes that carry the verdict (gate fail = 1, not-ready inspection = 1), every flag
// alias, and every argument-validation refusal. Real files on disk, real library calls underneath.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { benchSiaGateCommand, benchSiaImportCommand, benchSiaInspectCommand, benchSiaPlanCommand } from "./bench-sia-command.js";
import { benchTauGateCommand, benchTauImportCommand, benchTauPlanCommand } from "./bench-tau-command.js";
import { verifyOmegaEvidenceIntegrity } from "@omega/core";

async function run(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((c: string | Uint8Array) => {
    out += typeof c === "string" ? c : Buffer.from(c).toString("utf8");
    return true;
  }) as typeof process.stdout.write);
  try {
    return { code: await fn(), out };
  } finally {
    spy.mockRestore();
  }
}

let tmp: string;
beforeAll(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-sia-tau-text-")); });
afterAll(async () => { await rm(tmp, { recursive: true, force: true }); });

async function siaTask(name: string, opts: { withPrivate?: boolean; withPublic?: boolean } = {}): Promise<string> {
  const dir = path.join(tmp, name);
  await mkdir(path.join(dir, "data/public"), { recursive: true });
  await mkdir(path.join(dir, "reference"), { recursive: true });
  if (opts.withPublic !== false) {
    await writeFile(path.join(dir, "data/public/task.md"), "Solve it.\n");
    await writeFile(path.join(dir, "data/public/evaluate.py"), "def evaluate(p):\n    return {'accuracy': 1.0}\n");
  }
  if (opts.withPrivate !== false) {
    await mkdir(path.join(dir, "data/private"), { recursive: true });
    await writeFile(path.join(dir, "data/private/labels.json"), "{\"label\":\"private-label\"}\n");
  }
  await writeFile(path.join(dir, "reference/reference_target_agent.py"), "print('r')\n");
  await writeFile(path.join(dir, "reference/SAMPLE_TASK_DESCRIPTIONS.md"), "Example.\n");
  return dir;
}

async function siaRun(name: string, accuracies: readonly number[]): Promise<string> {
  const runDir = path.join(tmp, name);
  await mkdir(runDir, { recursive: true });
  for (const [i, acc] of accuracies.entries()) {
    const gen = path.join(runDir, `gen_${i + 1}`);
    await mkdir(gen, { recursive: true });
    await writeFile(path.join(gen, "target_agent.py"), `print(${i})\n`);
    await writeFile(path.join(gen, "agent_execution.json"), JSON.stringify([{ role: "assistant", content: "x" }]));
    await writeFile(path.join(gen, "results.json"), JSON.stringify({ accuracy: acc }));
  }
  return runDir;
}

describe("SIA commands: text output, exit codes and refusals", () => {
  it("sia-plan prints the manifest (bundled task) and honours every alias flag", async () => {
    const out = path.join(tmp, "plan-text.json");
    const r = await run(() => benchSiaPlanCommand([
      "--task", "gpqa", "--max-gen", "3", "--meta_model", "m/meta", "--task_model", "m/task",
      "--sia-executable", "/opt/sia", "--working-directory", "/work", "--env", "A=1", "--env", "B=2",
      "--extra-arg", "--fast", "--out", out
    ]));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Mode: bundled-task");
    expect(r.out).toContain("Task: gpqa");
    expect(r.out).toContain("Max generations: 3");
    expect(r.out).toContain("Backend: ");
    expect(r.out).toMatch(/Command: \/opt\/sia /);
    expect(r.out).toContain(`Manifest written: ${out}`);
    expect(r.out).toContain("Dry plan: yes");
    const manifest = JSON.parse(await readFile(out, "utf8"));
    expect(manifest.maxGenerations).toBe(3);
    expect(manifest.command.join(" ")).toContain("m/meta");
    expect(manifest.command.join(" ")).toContain("m/task");
    expect(manifest.command).toContain("--fast");
  });

  it("sia-plan with a task directory (positional) prints Task dir, and refuses a bad task/backend/int", async () => {
    const dir = await siaTask("plan-dir");
    const r = await run(() => benchSiaPlanCommand([dir, "--backend", "claude"]));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Task dir: ${dir}`);
    await expect(benchSiaPlanCommand(["--task", "not-a-task"])).rejects.toThrow("Unsupported SIA bundled task: not-a-task");
    await expect(benchSiaPlanCommand(["--task", "gpqa", "--backend", "gpt"])).rejects.toThrow("Unsupported SIA backend: gpt");
    await expect(benchSiaPlanCommand(["--task", "gpqa", "--max-generations", "0"])).rejects.toThrow("--max-generations must be a positive integer.");
    await expect(benchSiaPlanCommand([])).rejects.toThrow("exactly one of task or taskDir");
  });

  it("sia-inspect: a ready task exits 0 (optional findings do not block); a task with no public files exits 1 with findings", async () => {
    const ok = await siaTask("insp-ok");
    const good = await run(() => benchSiaInspectCommand([ok, "--task-id", "t1", "--shared-dir", path.join(ok, "reference")]));
    expect(good.code).toBe(0);
    expect(good.out).toContain("Task: t1");
    expect(good.out).toContain("Ready: yes");
    expect(good.out).toContain("Private data present: yes");
    expect(good.out).toContain("missing optional shared sample_agent_execution.json");
    expect(good.out).not.toContain("private-label");

    const bad = await siaTask("insp-bad", { withPublic: false, withPrivate: false });
    const r = await run(() => benchSiaInspectCommand([bad]));
    expect(r.code).toBe(1);
    expect(r.out).toContain("Ready: no");
    expect(r.out).toContain("Findings:");
    await expect(benchSiaInspectCommand([])).rejects.toThrow("Usage: omega bench sia-inspect");
  });

  it("sia-import prints evidence text (metric, best, delta) and writes --out; the full flag set is accepted", async () => {
    const runDir = await siaRun("run-text", [0.4, 0.9]);
    const insp = await siaTask("imp-task");
    const inspOut = path.join(tmp, "insp.json");
    await run(() => benchSiaInspectCommand([insp, "--task-id", "t1", "--out", inspOut, "--json"]));
    const planOut = path.join(tmp, "plan-for-import.json");
    await run(() => benchSiaPlanCommand(["--task", "gpqa", "--run-id", "run-text", "--out", planOut, "--json"]));
    const evOut = path.join(tmp, "ev-text.json");
    const r = await run(() => benchSiaImportCommand([
      runDir, "--task-inspection", inspOut, "--manifest", planOut, "--metric", "accuracy", "--metric-direction", "higher",
      "--source-url", "https://example.test/sia", "--source-commit", "abc123", "--out", evOut
    ]));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Generations: 2");
    expect(r.out).toContain("Evaluated: 2");
    expect(r.out).toContain("Primary metric: accuracy");
    expect(r.out).toContain("Best value: 0.9");
    expect(r.out).toMatch(/Delta: 0\.5/);
    expect(r.out).toContain(`Evidence written: ${evOut}`);
    expect(r.out).toContain("Private data not imported: yes");
    const ev = JSON.parse(await readFile(evOut, "utf8"));
    expect(ev.sourceRepository).toMatchObject({ url: "https://example.test/sia", commit: "abc123" });
    expect(ev.summary.bestMetricValue).toBe(0.9);
    // commit alone falls back to the manifest's repository url
    const commitOnly = await run(() => benchSiaImportCommand([runDir, "--manifest", planOut, "--source-commit", "def456", "--json"]));
    expect(JSON.parse(commitOnly.out).evidence.sourceRepository.commit).toBe("def456");
  });

  it("sia-import: lower-is-better direction aliases flip the improvement sign; bad direction/manifest/inspection are refused", async () => {
    const runDir = await siaRun("run-lower", [0.9, 0.4]);
    const lower = await run(() => benchSiaImportCommand([runDir, "--primary-metric", "accuracy", "--metric-direction", "minimize", "--json"]));
    const ev = JSON.parse(lower.out).evidence;
    expect(ev.summary.bestMetricValue).toBe(0.4);
    expect(ev.summary.bestGeneration).toBe(2);
    await expect(benchSiaImportCommand([runDir, "--metric-direction", "sideways"])).rejects.toThrow("Unsupported SIA metric direction: sideways");
    await expect(benchSiaImportCommand([])).rejects.toThrow("Usage: omega bench sia-import");
    const notManifest = path.join(tmp, "not-manifest.json");
    await writeFile(notManifest, JSON.stringify({ protocol: "other" }));
    await expect(benchSiaImportCommand([runDir, "--manifest", notManifest])).rejects.toThrow("SIA manifest file must contain omega-sia-reference-run-manifest/v0");
    await expect(benchSiaImportCommand([runDir, "--task-inspection", notManifest])).rejects.toThrow("SIA task inspection file must contain");
  });

  it("sia-gate: passes (exit 0) and fails (exit 1) on the evidence, prints reasons, and validates thresholds and metadata", async () => {
    const runDir = await siaRun("run-gate", [0.5, 0.6]);
    const evOut = path.join(tmp, "ev-gate.json");
    await run(() => benchSiaImportCommand([runDir, "--primary-metric", "accuracy", "--out", evOut, "--json"]));
    const pass = await run(() => benchSiaGateCommand([evOut, "--primary-metric", "accuracy", "--min-primary-metric", "0.55", "--id", "gate-1", "--name", "SIA gate"]));
    expect(pass.code).toBe(0);
    expect(pass.out).toContain("SIA reference gate: passed");
    expect(pass.out).toContain("Metric: accuracy");
    const fail = await run(() => benchSiaGateCommand([evOut, "--primary-metric", "accuracy", "--min-primary-metric", "0.99", "--max-primary-metric", "1", "--min-generations", "5", "--require-improvement", "--metadata", "{\"suite\":\"x\"}", "--out", path.join(tmp, "gate-fail.json")]));
    expect(fail.code).toBe(1);
    expect(fail.out).toContain("SIA reference gate: failed");
    expect(fail.out).toContain("Reasons:");
    expect(JSON.parse(await readFile(path.join(tmp, "gate-fail.json"), "utf8")).passed).toBe(false);
    const failJson = await run(() => benchSiaGateCommand([evOut, "--min-primary-metric", "0.99", "--json"]));
    expect(failJson.code).toBe(1);
    expect(JSON.parse(failJson.out).gate.passed).toBe(false);
    const passJson = await run(() => benchSiaGateCommand([evOut, "--min-primary-metric", "0.55", "--json"]));
    expect(passJson.code).toBe(0);
    const notReadyDir = await siaTask("insp-bad-json", { withPublic: false, withPrivate: false });
    const notReadyJson = await run(() => benchSiaInspectCommand([notReadyDir, "--json"]));
    expect(notReadyJson.code).toBe(1);
    await expect(benchSiaGateCommand([])).rejects.toThrow("Usage: omega bench sia-gate");
    await expect(benchSiaGateCommand([evOut, "--min-primary-metric", "high"])).rejects.toThrow("--min-primary-metric must be a number.");
    await expect(benchSiaGateCommand([evOut, "--metadata", "[1]"])).rejects.toThrow("--metadata must be a JSON object.");
    const notEvidence = path.join(tmp, "not-ev.json");
    await writeFile(notEvidence, "{}");
    await expect(benchSiaGateCommand([notEvidence])).rejects.toThrow("SIA evidence file must contain omega-sia-reference-run-evidence/v0");
  });
});

async function tauRun(name: string, domain: string, rewards: Record<string, number[]>): Promise<string> {
  const dir = path.join(tmp, name);
  await mkdir(dir, { recursive: true });
  const simulations = Object.entries(rewards).flatMap(([task, rs]) =>
    rs.map((reward, i) => ({ id: `${task}-${i + 1}`, task_id: task, trial: i + 1, reward_info: { reward }, termination_reason: reward === 1 ? "agent_stop" : "max_steps", agent_cost: 0.1, user_cost: 0.05, duration: 10, messages: [{ role: "user", content: "PRIVATE" }] })));
  await writeFile(path.join(dir, "results.json"), JSON.stringify({
    info: { git_commit: "1746a25", num_trials: Object.values(rewards)[0]!.length, max_steps: 200, max_errors: 10, seed: 300, agent_info: { implementation: "llm_agent", llm: "x/omega", llm_args: {} }, user_info: { implementation: "user_simulator", llm: "x/user", llm_args: {} }, environment_info: { domain_name: domain } },
    tasks: Object.keys(rewards).map((id) => ({ id, instruction: "PRIVATE" })),
    simulations
  }));
  return dir;
}

describe("tau-bench commands: text output, exit codes and refusals", () => {
  it("tau-plan prints one command per domain; --all-domains, --domain and every optional flag are honoured", async () => {
    const base = ["--agent-llm", "a/llm", "--user-llm", "u/llm"];
    const core = await run(() => benchTauPlanCommand(base));
    expect(core.code).toBe(0);
    expect(core.out).toContain("Agent LLM: a/llm");
    expect(core.out).toContain("Modality: ");
    const coreDomains = (core.out.match(/^ {2}(\w+): /gmu) ?? []).length;
    const all = await run(() => benchTauPlanCommand([...base, "--all-domains"]));
    expect((all.out.match(/^ {2}(\w+): /gmu) ?? []).length).toBeGreaterThan(coreDomains);
    const one = await run(() => benchTauPlanCommand([...base, "--domain", "retail", "--num-trials", "4", "--num-tasks", "7", "--task-id", "t1", "--task-id", "t2",
      "--max-steps", "50", "--max-errors", "3", "--max-concurrency", "2", "--seed", "11", "--timeout", "90.5", "--tau", "/bin/tau2", "--cwd", "/w", "--env", "K=V", "--extra-arg", "--x", "--task-split-name", "base", "--task-set-name", "set1", "--audio-native", "--audio-native-provider", "p", "--audio-native-model", "m", "--speech-complexity", "regular", "--dataset-version", "v9", "--json"]));
    const manifest = JSON.parse(one.out).manifest;
    expect(manifest.domains).toEqual(["retail"]);
    expect(manifest.numTrials).toBe(4);
    const cmd = manifest.commands[0].command.join(" ");
    expect(cmd).toContain("/bin/tau2");
    expect(cmd).toContain("--task-ids");
    expect(cmd).toContain("t1");
    expect(manifest.modality).toBe("voice");
    expect(JSON.parse((await run(() => benchTauPlanCommand([...base, "--json"]))).out).manifest.modality).not.toBe("voice");
  });

  it("tau-plan refuses missing required flags, unknown domains and bad numerics", async () => {
    await expect(benchTauPlanCommand(["--user-llm", "u"])).rejects.toThrow("--agent-llm is required.");
    await expect(benchTauPlanCommand(["--agent-llm", "a"])).rejects.toThrow("--user-llm is required.");
    const base = ["--agent-llm", "a", "--user-llm", "u"];
    await expect(benchTauPlanCommand([...base, "--domain", "mars"])).rejects.toThrow("Unsupported tau-bench domain mars.");
    await expect(benchTauPlanCommand([...base, "--num-trials", "0"])).rejects.toThrow("--num-trials must be a positive integer.");
    await expect(benchTauPlanCommand([...base, "--seed", "1.5"])).rejects.toThrow("--seed must be an integer.");
    await expect(benchTauPlanCommand([...base, "--timeout", "soon"])).rejects.toThrow("--timeout must be a finite number.");
  });

  it("tau-import prints evidence text; a manifest + commit-only source falls back to the tau2 repo; usage and bad manifest are refused", async () => {
    const dir = await tauRun("tau-a", "retail", { "task-a": [1, 1, 1, 1], "task-b": [1, 0, 1, 0] });
    const planOut = path.join(tmp, "tau-plan.json");
    await run(() => benchTauPlanCommand(["--agent-llm", "a", "--user-llm", "u", "--domain", "retail", "--out", planOut, "--json"]));
    const evOut = path.join(tmp, "tau-ev.json");
    const r = await run(() => benchTauImportCommand(["--path", dir, "--manifest", planOut, "--source-commit", "c0ffee", "--dataset-version", "v2", "--out", evOut]));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Domains: retail");
    expect(r.out).toContain("Trials: 8");
    expect(r.out).toContain("Success rate: 0.7500");
    expect(r.out).toContain("Transcripts redacted: yes");
    expect(r.out).toContain("Raw messages imported: no");
    expect(r.out).not.toContain("PRIVATE");
    const ev = JSON.parse(await readFile(evOut, "utf8"));
    expect(ev.sourceRepository.commit).toBe("c0ffee");
    const withUrl = await run(() => benchTauImportCommand([dir, "--source-url", "https://example.test/tau", "--source-commit", "1", "--json"]));
    expect(JSON.parse(withUrl.out).evidence.sourceRepository).toMatchObject({ url: "https://example.test/tau", commit: "1" });
    await expect(benchTauImportCommand([])).rejects.toThrow("Usage: omega bench tau-import");
    const bad = path.join(tmp, "tau-bad.json");
    await writeFile(bad, JSON.stringify({ protocol: "nope" }));
    await expect(benchTauImportCommand([dir, "--manifest", bad])).rejects.toThrow("Expected tau-bench manifest");
    await writeFile(bad, "[]");
    await expect(benchTauImportCommand([dir, "--manifest", bad])).rejects.toThrow("Expected object at");
  });

  it("tau-gate exits 0/1 on the verdict, prints reasons, and every threshold flag changes the outcome it names", async () => {
    const dir = await tauRun("tau-g", "retail", { "task-a": [1, 1, 1, 1], "task-b": [1, 0, 1, 0] });
    const evOut = path.join(tmp, "tau-g-ev.json");
    await run(() => benchTauImportCommand([dir, "--out", evOut, "--json"]));
    const ok = await run(() => benchTauGateCommand([evOut, "--min-success-rate", "0.7", "--min-average-reward", "0.7", "--min-pass-at-k", "1:0.7", "--required-domain", "retail", "--id", "g", "--name", "G"]));
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("Tau-bench gate: passed");
    const tooHigh = await run(() => benchTauGateCommand([evOut, "--min-success-rate", "0.99", "--out", path.join(tmp, "tau-gate-fail.json")]));
    expect(tooHigh.code).toBe(1);
    expect(tooHigh.out).toContain("Reasons:");
    expect(JSON.parse(await readFile(path.join(tmp, "tau-gate-fail.json"), "utf8")).passed).toBe(false);
    const coreDomains = await run(() => benchTauGateCommand([evOut, "--require-core-domains"]));
    expect(coreDomains.code).toBe(1); // a retail-only run is not the core-domain set
    expect(coreDomains.out).toMatch(/airline|telecom|core domain/i);
    const missingDomain = await run(() => benchTauGateCommand([evOut, "--required-domain", "airline"]));
    expect(missingDomain.code).toBe(1);
    const strict = await run(() => benchTauGateCommand([evOut, "--min-trials", "99", "--min-evaluated-simulations", "99", "--max-unresolved-trials", "0", "--max-infrastructure-errors", "0", "--max-integrity-violations", "0", "--require-dataset-pinned", "--require-consistent-model-config", "--metadata", "suite=nightly", "--metadata", "n=3", "--metadata", "flag=true", "--json"]));
    expect(strict.code).toBe(1); // the verdict is the exit code under --json too: `tau-gate --json && publish` must not publish a failed gate
    const gate = JSON.parse(strict.out).gate;
    expect(gate.passed).toBe(false);
    expect(gate.evalResult.metadata).toMatchObject({ suite: "nightly", n: 3, flag: true });
  });

  it("tau-gate refuses malformed input before judging anything", async () => {
    await expect(benchTauGateCommand([])).rejects.toThrow("Usage: omega bench tau-gate");
    const ev = path.join(tmp, "tau-g-ev.json");
    await expect(benchTauGateCommand([ev, "--min-pass-at-k", "four:0.5"])).rejects.toThrow("Invalid --min-pass-at-k value four:0.5");
    await expect(benchTauGateCommand([ev, "--min-pass-at-k", "4:abc"])).rejects.toThrow("Invalid --min-pass-at-k score abc");
    await expect(benchTauGateCommand([ev, "--metadata", "nokeyvalue"])).rejects.toThrow("Invalid --metadata value nokeyvalue");
    await expect(benchTauGateCommand([ev, "--max-unresolved-trials", "-1"])).rejects.toThrow("--max-unresolved-trials must be a non-negative integer.");
    const notEv = path.join(tmp, "tau-not-ev.json");
    await writeFile(notEv, JSON.stringify({ protocol: "x" }));
    await expect(benchTauGateCommand([notEv])).rejects.toThrow("Expected tau-bench evidence");
  });
});

// Known issue #80: a gate's --out file is release evidence (`omega release create --eval-result`), so it records a digest.
describe("bench gate --out files record a sha256 digest", () => {
  it("sia-gate and tau-gate write an eval result whose digest matches its content", async () => {
    const runDir = await siaRun("run-digest", [0.5, 0.6]);
    const siaEvidence = path.join(tmp, "sia-digest-ev.json");
    await run(() => benchSiaImportCommand([runDir, "--primary-metric", "accuracy", "--out", siaEvidence, "--json"]));
    const siaOut = path.join(tmp, "sia-digest-gate.json");
    await run(() => benchSiaGateCommand([siaEvidence, "--primary-metric", "accuracy", "--min-primary-metric", "0.55", "--out", siaOut]));
    expect(verifyOmegaEvidenceIntegrity(JSON.parse(await readFile(siaOut, "utf8"))).state).toBe("verified");

    const tauDir = await tauRun("tau-digest", "retail", { "task-a": [1, 1, 1, 1], "task-b": [1, 0, 1, 0] });
    const tauEvidence = path.join(tmp, "tau-digest-ev.json");
    await run(() => benchTauImportCommand([tauDir, "--out", tauEvidence, "--json"]));
    const tauOut = path.join(tmp, "tau-digest-gate.json");
    await run(() => benchTauGateCommand([tauEvidence, "--min-success-rate", "0.7", "--out", tauOut]));
    expect(verifyOmegaEvidenceIntegrity(JSON.parse(await readFile(tauOut, "utf8"))).state).toBe("verified");
  });
});
