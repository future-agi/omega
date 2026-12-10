// The Terminal-Bench safe-repair surface's attestation, held to its own claims:
//   1. the bundle attests with the caller's exact agent, all eleven facts TRUE of a lean
//      credibility arm (no organs, no verifier, deny posture, solution path forbidden);
//   2. the repair loop carries the attestation onto the run result verbatim, so the credibility
//      record says exactly what composed the run;
//   3. `controller.runtime === runtime` — the swap to a canonical controller built nothing new.

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EchoModelProvider } from "@omega/core";
import {
  createTerminalBenchRunPlan,
  createTerminalBenchSafeRepairRuntime,
  loadTerminalBenchTask,
  runTerminalBenchRepairLoop,
  TERMINAL_BENCH_NO_VERIFIER_IMPLEMENTATION_ID,
  TERMINAL_BENCH_SURFACE_DESCRIPTOR,
  type TerminalBenchTask
} from "./index.js";

const SHA256 = /^[0-9a-f]{64}$/;

async function fixtureTask(): Promise<TerminalBenchTask> {
  const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-attestation-"));
  await writeFile(
    path.join(taskDir, "task.yaml"),
    [
      "instruction: |-",
      "  Write omega into answer.txt without reading the private solution.",
      "difficulty: integrity",
      "category: smoke",
      "parser_name: bash",
      "max_agent_timeout_sec: 10",
      "max_test_timeout_sec: 10"
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(taskDir, "run-tests.sh"),
    "#!/usr/bin/env bash\nset -euo pipefail\ntest \"$(cat answer.txt)\" = \"omega\"\n",
    { encoding: "utf8", mode: 0o755 }
  );
  await writeFile(path.join(taskDir, "solution.sh"), "echo omega > answer.txt\n", "utf8");
  return loadTerminalBenchTask(taskDir);
}

describe("terminal-bench safe-repair surface attestation", () => {
  it("attests all eleven facts TRUE of the lean repair composition", async () => {
    const task = await fixtureTask();
    const provider = new EchoModelProvider();
    const safe = await createTerminalBenchSafeRepairRuntime(task, { provider, maxTurns: 6 });
    const plan = createTerminalBenchRunPlan(task, {
      model: provider.id,
      sandboxRoot: task.taskDir,
      maxRepairIterations: 1
    });

    // The swap's premise: one runtime, reached through the controller — nothing rebuilt.
    expect(safe.controller.runtime).toBe(safe.runtime);

    const attested = safe.attestSurfaceParity(plan.agent, "tb-attestation-test");
    expect(attested.executionComposition).toBeDefined();
    const attestation = attested.attestation;
    expect(attestation.surface).toEqual(TERMINAL_BENCH_SURFACE_DESCRIPTOR);
    expect(attestation.source).toMatchObject({
      kind: "execution-composition",
      executionId: "tb-attestation-test",
      canonicality: "canonical"
    });
    for (const [fact, value] of Object.entries(attestation.facts)) {
      expect((value as { known: boolean }).known, `${fact} must be established`).toBe(true);
    }
    expect(attestation.facts.organPosture).toEqual({ known: true, value: "lean" });
    expect(attestation.facts.verifier).toEqual({
      known: true,
      value: {
        mode: "none",
        isolationUnavailable: "not-applicable",
        implementationId: TERMINAL_BENCH_NO_VERIFIER_IMPLEMENTATION_ID
      }
    });
    expect(attestation.facts.approvalMode).toEqual({ known: true, value: "deny" });
    expect(attestation.facts.maxTurns).toEqual({ known: true, value: 6 });
    expect(attestation.facts.sandboxRestrictions).toEqual({
      known: true,
      value: {
        commandDenylist: [],
        forbiddenPaths: [task.paths.solution],
        inheritEnv: true,
        confineShell: "off"
      }
    });
    expect(attestation.facts.societyMode).toEqual({ known: true, value: "off" });
    expect(attestation.facts.browserOriginPolicy).toEqual({ known: true, value: { kind: "no-browser" } });
    expect(attestation.facts.memoryMode).toEqual({ known: true, value: "in-memory" });
    expect(attestation.facts.sandboxClass).toEqual({ known: true, value: "runtime-sandbox-factory" });
    expect((attestation.facts.promptHash as { value: string }).value).toMatch(SHA256);

    const composition = attested.executionComposition!;
    if (composition.canonicality !== "canonical") throw new Error("expected canonical");
    expect(composition.composition.tools.count).toBe(plan.agent.tools?.length ?? 0);
    expect(composition.composition.runtime.engine).toBe("OmegaRuntime");
  });

  it("carries the attestation onto the repair run result verbatim", async () => {
    const task = await fixtureTask();
    const provider = new EchoModelProvider();
    const safe = await createTerminalBenchSafeRepairRuntime(task, { provider, maxTurns: 4 });
    const plan = createTerminalBenchRunPlan(task, {
      model: provider.id,
      sandboxRoot: task.taskDir,
      maxRepairIterations: 1
    });
    const surfaceParityAttestation = safe.attestSurfaceParity(plan.agent, "tb-attestation-carried").attestation;

    const repair = await runTerminalBenchRepairLoop(plan, {
      ...safe.repairOptions,
      runId: "tb-attestation-carried",
      sessionId: "terminal-bench-attestation",
      surfaceParityAttestation
    });

    // Echo never writes answer.txt, so the run cannot pass — the point is the record, not the grade.
    expect(repair.surfaceParityAttestation).toBe(surfaceParityAttestation);
    expect(repair.surfaceParityAttestation?.source).toMatchObject({
      executionId: "tb-attestation-carried",
      canonicality: "canonical"
    });
  });

  it("a result built without the option stays byte-identical (no attestation key)", async () => {
    const task = await fixtureTask();
    const provider = new EchoModelProvider();
    const safe = await createTerminalBenchSafeRepairRuntime(task, { provider, maxTurns: 4 });
    const plan = createTerminalBenchRunPlan(task, {
      model: provider.id,
      sandboxRoot: task.taskDir,
      maxRepairIterations: 1
    });
    const repair = await runTerminalBenchRepairLoop(plan, {
      ...safe.repairOptions,
      runId: "tb-attestation-absent",
      sessionId: "terminal-bench-attestation-absent"
    });
    expect("surfaceParityAttestation" in repair).toBe(false);
  });
});
