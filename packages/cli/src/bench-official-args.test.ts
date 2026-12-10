// Argument parsing for `omega bench official-*`: every alias, every refusal, and a consistency check
// between the two parsers that read the SAME flags (officialManifestFromArgs and
// terminalBenchOfficialRunOptionsFromArgs). If one learns a flag the other doesn't, a manifest built
// by `official-plan` and one built from the shared options would silently differ.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTerminalBenchOfficialRunManifest } from "@omega/bench";
import {
  officialManifestFromArgs,
  officialRunKindFromArg,
  parseOfficialEvidence,
  parseOfficialGateOrEvalResult,
  parseOfficialManifest,
  runnerEnvRecord,
  terminalBenchOfficialRunOptionsFromArgs
} from "./bench-official-command.js";

let tmp: string;
beforeAll(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-official-args-")); });
afterAll(async () => { await rm(tmp, { recursive: true, force: true }); });

const STRIP = ["id", "createdAt", "runId"] as const;
function comparable(manifest: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...manifest };
  for (const k of STRIP) delete copy[k];
  return copy;
}

describe("official run flag parsing", () => {
  const FULL = [
    "--runner", "harbor", "--uvx", "--harbor-executable", "/opt/harbor", "--harbor-package", "harbor-cli==1.2",
    "--dataset", "terminal-bench@2.0", "--dataset-path", "/data/tb", "--registry-path", "/data/registry.json",
    "--jobs-dir", "/out/jobs", "--job-name", "job-1",
    "--task-id", "t1", "--include-task-name", "t2", "--exclude-task-id", "x1", "--exclude-task-name", "x2",
    "--ak", "k=v", "--agent-kwarg", "k2=v2", "--ae", "A=1", "--agent-env", "B=2", "--ve", "V=1", "--runner-env", "R=1",
    "--mcp-config", "m.json", "--skill", "sk", "--share-org", "org", "--share-user", "usr", "--extra-arg", "--debug",
    "--n-tasks", "5", "--n-concurrent", "2", "--n-attempts", "3", "--global-timeout-multiplier", "1.5",
    "--no-rebuild", "--upload", "--public"
  ];
  // The scheduled-run parser takes agent/model separately, and the library refuses explicit
  // per-agent/per-test timeout seconds on a Harbor manifest, so those flags are covered on their own.
  const AGENT = ["--agent", "omega", "--model", "openai/gpt-4.1-mini"];

  it("maps every alias/flag onto the option it names", () => {
    const o = terminalBenchOfficialRunOptionsFromArgs(FULL) as Record<string, unknown>;
    expect(o).toMatchObject({
      runner: "harbor", launcher: "uvx", harborExecutable: "/opt/harbor", harborPackage: "harbor-cli==1.2",
      dataset: "terminal-bench@2.0", datasetPath: "/data/tb", localRegistryPath: "/data/registry.json",
      outputPath: "/out/jobs", jobName: "job-1",
      taskIds: ["t1", "t2"], excludeTaskIds: ["x1", "x2"], agentKwargs: ["k2=v2", "k=v"], agentEnv: ["B=2", "A=1"],
      verifierEnv: ["V=1"], runnerEnv: ["R=1"], mcpConfigs: ["m.json"], skills: ["sk"], shareOrgs: ["org"], shareUsers: ["usr"],
      extraArgs: ["--debug"], nTasks: 5, nConcurrent: 2, nAttempts: 3, globalTimeoutMultiplier: 1.5,
      noRebuild: true, uploadResults: true, uploadPublic: true
    });
  });

  it("per-agent and per-test timeout seconds parse to numbers", () => {
    expect(terminalBenchOfficialRunOptionsFromArgs(["--global-agent-timeout-sec", "600", "--global-test-timeout-sec", "300.5"])).toMatchObject({ globalAgentTimeoutSec: 600, globalTestTimeoutSec: 300.5 });
  });

  it("the two parsers agree: a manifest from argv equals a manifest from the shared options", async () => {
    const viaArgs = await officialManifestFromArgs([...FULL, ...AGENT]);
    const viaOptions = createTerminalBenchOfficialRunManifest({ ...terminalBenchOfficialRunOptionsFromArgs(FULL), agent: "omega", model: "openai/gpt-4.1-mini" });
    expect(comparable(viaArgs as never)).toEqual(comparable(viaOptions as never));
    expect(viaArgs.command.join(" ")).toMatch(/(--n-attempts|-k) 3/);
    expect(viaArgs.command.join(" ")).toContain("harbor-cli==1.2");
    expect(() => terminalBenchOfficialRunOptionsFromArgs(["--livestream"])).not.toThrow(); // parsed here; the library refuses it when building a manifest
    await expect(officialManifestFromArgs(["--runner", "harbor", "--agent", "oracle", "--livestream"])).rejects.toThrow("do not support livestream");
  });

  it("rejects an unknown runner/launcher/kind and a malformed runner env entry", () => {
    expect(() => terminalBenchOfficialRunOptionsFromArgs(["--runner", "docker"])).toThrow("Unsupported official runner: docker");
    expect(() => terminalBenchOfficialRunOptionsFromArgs(["--launcher", "pipx"])).toThrow("Unsupported official runner launcher: pipx");
    expect(terminalBenchOfficialRunOptionsFromArgs(["--launcher", "direct"])).toMatchObject({ launcher: "direct" });
    expect(() => officialRunKindFromArg("nightly")).toThrow("Unsupported official run kind: nightly");
    for (const kind of ["leaderboard", "public-subset", "local-dataset", "custom"] as const) expect(officialRunKindFromArg(kind)).toBe(kind);
    expect(runnerEnvRecord(undefined)).toBeUndefined();
    expect(runnerEnvRecord([])).toBeUndefined();
    expect(runnerEnvRecord(["A=1", "B=x=y"])).toEqual({ A: "1", B: "x=y" });
    expect(() => runnerEnvRecord(["NOVALUE"])).toThrow("Runner env entry must be KEY=VALUE.");
    expect(() => runnerEnvRecord(["=v"])).toThrow("Runner env entry must be KEY=VALUE.");
  });

  it("--omega-agent builds the bridge agent, forwards each omega flag, and refuses to combine with --agent", async () => {
    const o = terminalBenchOfficialRunOptionsFromArgs([
      "--omega-agent", "--omega-agent-dir", "/opt/omega-agent", "--omega-base-url", "http://llm.local/v1", "--omega-api-key-env", "MY_KEY",
      "--omega-max-turns", "40", "--omega-bridge-timeout-sec", "900", "--omega-verification-retry-count", "2", "--omega-verification-retry-max-turns", "6",
      "--omega-code-worker-out", "/w/out", "--omega-tb-code-worker-trace-out", "/w/trace", "--omega-code-worker-attempt-timeout-ms", "5000",
      "--omega-code-worker-process-retry-count", "1", "--omega-delegated-work-store", "/s/d.json", "--omega-mailbox-store", "/s/m.json",
      "--omega-attempt-strategy", "test-first", "--omega-attempt-strategies", "spec-audit"
    ]) as Record<string, unknown>;
    expect(String(o.agentImportPath)).toContain("omega_tb_agent");
    expect(o.runnerEnv).toContain("PYTHONPATH=/opt/omega-agent");
    const kwargs = (o.agentKwargs as string[]).join("\n");
    for (const needle of ["http://llm.local/v1", "MY_KEY", "40", "900", "/w/out", "/w/trace", "5000", "/s/d.json", "/s/m.json", "test-first", "spec-audit"]) {
      expect(kwargs, needle).toContain(needle);
    }
    await expect(officialManifestFromArgs(["--omega-agent", "--agent", "oracle"])).rejects.toThrow("--omega-agent cannot be combined with --agent or --agent-import-path.");
  });

  it("numeric flags that must be positive refuse zero and garbage", () => {
    for (const flag of ["--n-tasks", "--n-concurrent", "--n-attempts"]) {
      expect(() => terminalBenchOfficialRunOptionsFromArgs([flag, "0"]), flag).toThrow();
      expect(() => terminalBenchOfficialRunOptionsFromArgs([flag, "many"]), flag).toThrow();
    }
    for (const flag of ["--global-timeout-multiplier", "--global-agent-timeout-sec", "--global-test-timeout-sec"]) {
      expect(() => terminalBenchOfficialRunOptionsFromArgs([flag, "-1"]), flag).toThrow(`${flag} must be a positive number`);
      expect(() => terminalBenchOfficialRunOptionsFromArgs([flag, "soon"]), flag).toThrow(`${flag} must be a positive number`);
    }
    expect(() => terminalBenchOfficialRunOptionsFromArgs(["--n-tasks", "2.5"])).toThrow('--n-tasks must be an integer, got "2.5".');
    expect(() => terminalBenchOfficialRunOptionsFromArgs(["--n-tasks", "0"])).toThrow("--n-tasks must be a positive integer, got 0.");
  });

  it("--manifest short-circuits flag parsing and a bad manifest file is rejected with its label", async () => {
    const good = await officialManifestFromArgs(["--runner", "harbor", "--agent", "oracle", "--n-attempts", "2"]);
    const file = path.join(tmp, "manifest.json");
    await writeFile(file, JSON.stringify(good));
    expect((await officialManifestFromArgs(["--manifest", file, "--runner", "tb"])).runner).toBe("harbor");
    const bad = path.join(tmp, "bad-manifest.json");
    await writeFile(bad, JSON.stringify({ runner: "harbor" }));
    await expect(officialManifestFromArgs(["--manifest", bad])).rejects.toThrow(`Official manifest is missing runner, command, or integrity: ${bad}`);
    await writeFile(bad, "[]");
    await expect(officialManifestFromArgs(["--manifest", bad])).rejects.toThrow("Official manifest must be an object");
    expect(() => parseOfficialManifest({ runner: "x", command: [], integrity: {} }, "m")).toThrow("missing runner");
  });
});

describe("official evidence/gate file parsing", () => {
  it("evidence may be wrapped or bare; anything without id/summary/integrity is rejected", () => {
    const evidence = { id: "e", summary: {}, integrity: {} };
    expect(parseOfficialEvidence(evidence, "l")).toBe(evidence);
    expect(parseOfficialEvidence({ evidence }, "l")).toBe(evidence);
    expect(() => parseOfficialEvidence({ id: "e" }, "f.json")).toThrow("Official evidence file must contain evidence with id, summary, and integrity: f.json");
    expect(() => parseOfficialEvidence(null, "f")).toThrow();
  });

  it("a gate file is recognised as a gate or as an EvalSuiteResult, else refused", () => {
    const evalResult = { id: "r", passed: true };
    const gate = { evalResult, passed: true, reasons: [] };
    expect(parseOfficialGateOrEvalResult(gate, "l")).toEqual({ kind: "gate", gate });
    expect(parseOfficialGateOrEvalResult({ gate }, "l")).toEqual({ kind: "gate", gate });
    expect(parseOfficialGateOrEvalResult(evalResult, "l")).toEqual({ kind: "eval", evalResult });
    expect(parseOfficialGateOrEvalResult({ evalResult }, "l")).toEqual({ kind: "eval", evalResult });
    expect(() => parseOfficialGateOrEvalResult({ passed: true }, "g.json")).toThrow("Benchmark gate file must contain a gate or EvalSuiteResult: g.json");
  });
});
