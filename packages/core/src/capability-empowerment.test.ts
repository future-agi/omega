import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutePort, ExecuteResult } from "./executed-reality-gate.js";
import {
  measureEmpowerment,
  empowermentDelta,
  rewardForCapability,
  type OutcomeProbe,
} from "./capability-empowerment.js";

// A REAL execute port: runs the probe via bash so reachability comes from actual execution, not a stub.
const bashExecute: ExecutePort = async (script): Promise<ExecuteResult> => {
  const r = spawnSync("bash", ["-lc", script], { encoding: "utf8", timeout: 20000 });
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.signal === "SIGTERM" };
};

describe("capability-empowerment (the empowerment reward)", () => {
  let dir: string;
  let toolPath: string;

  // Three outcomes. WITHOUT any tool, the agent can only `echo` (outcome A reachable). The "tool" is a script
  // `convert` that turns nm->cm^-1 — installing it makes outcomes B and C reachable. This models a tool widening
  // the action->outcome channel: empowerment goes up by exactly the outcomes the tool unlocks.
  const probeEcho: OutcomeProbe = { id: "echo-works", script: 'test "$(echo hi)" = "hi"' };
  const probeConvert: OutcomeProbe = { id: "convert-633nm", script: 'test "$("$TOOL" 633)" = "15798"' };
  const probeConvertBig: OutcomeProbe = { id: "convert-532nm", script: 'test "$("$TOOL" 532)" = "18797"' };
  const probes = [probeEcho, probeConvert, probeConvertBig];

  // Ports that inject TOOL=<path> (with tool present) vs TOOL=/nonexistent (tool absent) into the probe env.
  const withToolAt = (p: string): ExecutePort => async (script, opts) =>
    bashExecute(`export TOOL='${p}'\n${script}`, opts);
  const withoutTool: ExecutePort = async (script, opts) =>
    bashExecute(`export TOOL='/nonexistent/tool'\n${script}`, opts);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "omega-empower-"));
    toolPath = join(dir, "convert");
    // round(1e7 / nm): 633->15797, 532->18797. A real, capability-expanding tool.
    writeFileSync(toolPath, '#!/usr/bin/env bash\npython3 -c "import sys;print(round(1e7/float(sys.argv[1])))" "$1"\n');
    chmodSync(toolPath, 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("measures reachable outcomes and empowerment in bits", async () => {
    const without = await measureEmpowerment({ probes, execute: withoutTool });
    expect(without.reachable).toBe(1); // only echo
    expect(without.bits).toBe(0); // 1 reachable outcome = no control = 0 bits

    const withTool = await measureEmpowerment({ probes, execute: withToolAt(toolPath) });
    expect(withTool.reachable).toBe(3); // echo + both conversions
    expect(withTool.bits).toBeCloseTo(Math.log2(3), 5);
  });

  it("REWARDS a real capability-expanding tool with a positive empowerment delta", async () => {
    const { delta } = await rewardForCapability({
      probes,
      executeWithout: withoutTool,
      executeWith: withToolAt(toolPath),
    });
    expect(delta.dReachable).toBe(2);
    expect(delta.newlyReached).toEqual(["convert-633nm", "convert-532nm"]);
    expect(delta.regressed).toEqual([]);
    expect(delta.dBits).toBeGreaterThan(0);
  });

  it("gives ZERO reward to a no-op tool (kills capability theater)", async () => {
    const noopPath = join(dir, "noop");
    writeFileSync(noopPath, '#!/usr/bin/env bash\necho nothing\n');
    chmodSync(noopPath, 0o755);
    const { delta } = await rewardForCapability({
      probes,
      executeWithout: withoutTool,
      executeWith: withToolAt(noopPath), // present, but does not achieve the target outcomes
    });
    expect(delta.dReachable).toBe(0);
    expect(delta.newlyReached).toEqual([]);
  });

  it("noisy-TV guard: an UNRELIABLE tool does not count as control under a reliability threshold", async () => {
    // A flaky tool: deterministically alternates success and failure. Under trials=6 / threshold=1.0 it must
    // never count as reachable. A deterministic fixture keeps this reliability test from becoming flaky itself.
    const flakyPath = join(dir, "flaky");
    writeFileSync(
      flakyPath,
      '#!/usr/bin/env bash\ncount_file="${BASH_SOURCE[0]}.count"\ncount=$(cat "$count_file" 2>/dev/null || echo 0)\ncount=$((count + 1))\nprintf "%s" "$count" > "$count_file"\nif (( count % 2 == 0 )); then python3 -c "import sys;print(round(1e7/float(sys.argv[1])))" "$1"; else echo 0; fi\n',
    );
    chmodSync(flakyPath, 0o755);
    const res = await measureEmpowerment({
      probes: [probeConvert, probeConvertBig],
      execute: withToolAt(flakyPath),
      trials: 6,
      reliabilityThreshold: 1.0,
    });
    expect(res.reachable).toBe(0); // unreliable achievement = not real control
  });

  it("surfaces REGRESSION: a tool that breaks an existing ability is flagged", async () => {
    const before = { reachable: 2, bits: 1, reachedIds: ["a", "b"], total: 3 };
    const after = { reachable: 2, bits: 1, reachedIds: ["a", "c"], total: 3 };
    const delta = empowermentDelta(before, after);
    expect(delta.newlyReached).toEqual(["c"]);
    expect(delta.regressed).toEqual(["b"]);
    expect(delta.dReachable).toBe(0); // net flat, but the regression is visible — not silently rewarded
  });
});
