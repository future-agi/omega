// The `omega bench <command>` dispatch path for commands whose only prior tests called the command
// function directly (or nothing at all): argv goes through main(), the real dispatcher, and the
// printed output + exit code are asserted. A command that is registered but unreachable, or that
// swallows a usage error into exit 0, fails here.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listTerminalBenchPolicyPresets } from "@omega/bench";

const TERMINAL_BENCH_POLICY_PRESETS = listTerminalBenchPolicyPresets();
import { main } from "./index.js";

let cwd: string;
let previousCwd: string;
let home: string;

beforeAll(() => {
  previousCwd = process.cwd();
  home = mkdtempSync(path.join(tmpdir(), "omega-bench-dispatch-home-"));
  cwd = mkdtempSync(path.join(tmpdir(), "omega-bench-dispatch-cwd-"));
  process.chdir(cwd);
  process.env.HOME = home;
  process.env.OMEGA_HOME = home;
});
afterAll(() => {
  process.chdir(previousCwd);
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

async function omega(...argv: string[]): Promise<{ out: string; code: number }> {
  let out = "";
  const capture = (chunk: string | Uint8Array): boolean => { out += chunk.toString(); return true; };
  const o = vi.spyOn(process.stdout, "write").mockImplementation(capture);
  const e = vi.spyOn(process.stderr, "write").mockImplementation(capture);
  const previous = process.exitCode;
  try {
    process.exitCode = undefined;
    try {
      await main(["bench", ...argv]);
    } catch (error) {
      // index.ts prints a thrown command error to stderr and exits 1; do the same here.
      out += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { out, code: typeof process.exitCode === "number" ? process.exitCode : 0 };
  } finally {
    o.mockRestore();
    e.mockRestore();
    process.exitCode = previous;
  }
}

describe("omega bench policy-presets / policy-preset", () => {
  it("policy-presets --json lists exactly the library's presets, in order", async () => {
    const r = await omega("policy-presets", "--json");
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out);
    expect(parsed.count).toBe(TERMINAL_BENCH_POLICY_PRESETS.length);
    expect(parsed.presets.map((p: { id: string }) => p.id)).toEqual(TERMINAL_BENCH_POLICY_PRESETS.map((p) => p.id));
  });

  it("policy-presets text names every preset id and its scope", async () => {
    const r = await omega("policy-presets");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Terminal-Bench policy presets:");
    for (const p of TERMINAL_BENCH_POLICY_PRESETS) expect(r.out).toContain(`- ${p.id}: ${p.name} (${p.scope})`);
  });

  it("policy-preset <id> prints that preset (json carries its gate), unknown ids and a missing id fail", async () => {
    const first = TERMINAL_BENCH_POLICY_PRESETS[0]!;
    const json = await omega("policy-preset", first.id, "--json");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out).preset).toMatchObject({ id: first.id, name: first.name, scope: first.scope });
    expect((await omega("policy-preset", first.id)).out).toContain(first.name);
    const unknown = await omega("policy-preset", "no-such-preset");
    expect(unknown.code).not.toBe(0);
    expect(unknown.out).toContain("Unsupported Terminal-Bench policy preset: no-such-preset");
    const missing = await omega("policy-preset");
    expect(missing.out).toContain("Usage: omega bench policy-preset <presetId> [--json]");
  });
});

describe("omega bench schedule-runs", () => {
  it("an absent store is an empty list, text and json, and the default store path is the documented one", async () => {
    const json = await omega("schedule-runs", "--json");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual({ store: path.join(".omega", "bench-scheduled-runs.json"), count: 0, records: [] });
    const text = await omega("schedule-runs");
    expect(text.out).toContain("Scheduled benchmark run store: .omega/bench-scheduled-runs.json");
    expect(text.out).toContain("Runs: 0");
  });
});

describe("omega bench repair-* and submission-remote-execute dispatch", () => {
  const needsStore: ReadonlyArray<readonly [string, string]> = [
    ["repair-list", "--repair-store is required."],
    ["repair-get", "--repair-store is required."],
    ["repair-report", "--repair-store is required."],
    ["repair-regression", "--repair-store is required."],
    ["repair-checkpoints", "--checkpoint-store is required."],
    ["repair-checkpoint-get", "--checkpoint-store is required."],
    ["repair-snapshots", "--snapshot-store is required."],
    ["repair-snapshot-get", "--snapshot-store is required."]
  ];
  for (const [command, message] of needsStore) {
    it(`${command} without its store flag fails with exit 1 and says which flag`, async () => {
      const r = await omega(command);
      expect(r.code).toBe(1);
      expect(r.out).toContain(message);
    });
  }

  it("submission-remote-execute without --plan prints its usage and fails", async () => {
    const r = await omega("submission-remote-execute");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("Usage: omega bench submission-remote-execute --plan remote-plan.json [--execute] [--allow-remote] [--json]");
  });

  it("sia-*/tau-* reach their commands through the dispatcher and report usage errors", async () => {
    for (const [cmd, needle] of [
      ["sia-plan", "exactly one of task or taskDir"], ["sia-inspect", "Usage: omega bench sia-inspect"], ["sia-import", "Usage: omega bench sia-import"],
      ["sia-gate", "Usage: omega bench sia-gate"], ["tau-plan", "--agent-llm is required."], ["tau-import", "Usage: omega bench tau-import"], ["tau-gate", "Usage: omega bench tau-gate"]
    ] as const) {
      const r = await omega(cmd);
      expect(r.code, cmd).toBe(1);
      expect(r.out, cmd).toContain(needle);
    }
  });
});
