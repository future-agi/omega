import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capabilityPacksCommand } from "./capability-packs-command.js";

/**
 * Capability-pack readiness needs real doctor and eval results. A bare `--doctor-passed`/`--eval-passed` is not evidence:
 * `install` runs the check instead, and `plan` (which runs nothing) stays blocked and says why. A supplied report counts
 * only when it is a check report from `omega capability-packs check` bound to this pack (id, version and content
 * fingerprint), made by the same omega version with the same commands, and not older than the documented window.
 */

const SKILL = `---
name: verification-skill
description: Verify capability pack checks.
allowed-tools:
  - Read
triggers:
  - verify capability pack
---

# Verification Skill

Keep activation evidence visible.
`;

/** The check commands, named the same on check, plan and install (a report counts only for the commands that run). */
const COMMANDS = ["--doctor-command", "true", "--eval-command", "true"];

const GATES = [
  "--source", "local", "--source-version", "git:real-checks", "--trusted-local", "--trust-local-source", "--permission-reviewed",
  "--memory-reviewed", "--rollback-ref", "rollback-real-checks"
];

describe("capability-pack readiness requires real doctor and eval results", () => {
  let omegaHome: string;
  let previousOmegaHome: string | undefined;
  let tmp: string;

  beforeEach(async () => {
    previousOmegaHome = process.env.OMEGA_HOME;
    omegaHome = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-checks-home-"));
    process.env.OMEGA_HOME = omegaHome;
    tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-checks-"));
  });

  afterEach(async () => {
    if (previousOmegaHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = previousOmegaHome;
    await rm(omegaHome, { recursive: true, force: true });
    await rm(tmp, { recursive: true, force: true });
  });

  async function pack(name = "operator-skills-pack", skill = SKILL): Promise<string> {
    const root = path.join(tmp, name);
    await writeSkill(root, "skills/verification-skill/SKILL.md", skill);
    return root;
  }

  function storeArgs(): string[] {
    return ["--store", path.join(tmp, "installations.json"), "--journal", path.join(tmp, "journal.jsonl"), "--workspace", path.join(tmp, "workspace")];
  }

  /** A passing check report for `root`, written by `omega capability-packs check`. */
  async function report(root: string, label: "doctor" | "eval", file: string): Promise<string> {
    const out = path.join(tmp, file);
    const result = await runJson(["check", root, `--${label}`, `--${label}-command`, "true", "--out", out, ...GATES.slice(0, 5), "--json"]);
    expect(result.report.passed).toBe(true);
    return out;
  }

  it("a bare --doctor-passed runs doctor before ready", async () => {
    const root = await pack();
    const planned = await runJson(["plan", root, ...GATES, "--doctor-passed", "--eval-passed", "--json"]);
    expect(planned.plan.status).toBe("blocked");
    expect(planned.plan.failedGates).toEqual(expect.arrayContaining(["doctor_passed", "eval_passed"]));
    expect(planned.checkIssues.join("\n")).toContain("--doctor-passed is not evidence");

    const installed = await runJson([
      "install", root, ...GATES, "--doctor-passed", "--doctor-command", "printf ran > doctor-ran.txt", "--eval-passed", "--eval-command", "true",
      ...storeArgs(), "--json"
    ]);
    expect(existsSync(path.join(root, "doctor-ran.txt"))).toBe(true);
    expect(installed.installed).toBe(true);
    expect(installed.commandReports.map((item: { label: string }) => item.label)).toEqual(["doctor", "eval"]);

    // A doctor that fails when it is run keeps the install blocked.
    const failed = await runJson(["install", root, ...GATES, "--doctor-passed", "--doctor-command", "exit 4", "--eval-passed", "--eval-command", "true",
      ...storeArgs(), "--json"], 1);
    expect(failed.installed).toBe(false);
  });

  it("a report for another pack or version is refused", async () => {
    const root = await pack();
    const other = await pack("other-pack", SKILL.replace("Keep activation evidence visible.", "Another pack."));
    const doctor = await report(other, "doctor", "other-doctor.json");
    const evalReport = await report(root, "eval", "eval.json");
    const planned = await runJson(["plan", root, ...GATES, ...COMMANDS, "--doctor-report", doctor, "--eval-report", evalReport, "--json"]);
    expect(planned.plan.status).toBe("blocked");
    expect(planned.plan.failedGates).toEqual(["doctor_passed"]);
    expect(planned.checkIssues.join("\n")).toContain("another pack");

    const own = await report(root, "doctor", "doctor.json");
    const file = JSON.parse(await readFile(own, "utf8")) as Record<string, unknown>;
    await writeFile(own, JSON.stringify({ ...file, packVersion: "9.9.9" }), "utf8");
    const versioned = await runJson(["install", root, ...GATES, ...COMMANDS, "--doctor-report", own, "--eval-report", evalReport, ...storeArgs(), "--json"], 1);
    expect(versioned.installed).toBe(false);
    expect(versioned.plan.failedGates).toEqual(["doctor_passed"]);
    expect(versioned.checkIssues.join("\n")).toContain("version");
  });

  it("a stale report is refused", async () => {
    const root = await pack();
    const doctor = await report(root, "doctor", "doctor.json");
    const evalReport = await report(root, "eval", "eval.json");
    const file = JSON.parse(await readFile(doctor, "utf8")) as Record<string, unknown>;
    await writeFile(doctor, JSON.stringify({ ...file, createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString() }), "utf8");
    const planned = await runJson(["plan", root, ...GATES, ...COMMANDS, "--doctor-report", doctor, "--eval-report", evalReport, "--json"]);
    expect(planned.plan.status).toBe("blocked");
    expect(planned.plan.failedGates).toEqual(["doctor_passed"]);
    expect(planned.checkIssues.join("\n")).toContain("older than");
  });

  it("a verified report for this pack yields ready", async () => {
    const root = await pack();
    const doctor = await report(root, "doctor", "doctor.json");
    const evalReport = await report(root, "eval", "eval.json");
    const planned = await runJson(["plan", root, ...GATES, ...COMMANDS, "--doctor-report", doctor, "--eval-report", evalReport, "--json"]);
    expect(planned.plan.status).toBe("ready");
    const installed = await runJson(["install", root, ...GATES, ...COMMANDS, "--doctor-report", doctor, "--eval-report", evalReport, ...storeArgs(), "--json"]);
    expect(installed.installed).toBe(true);
    expect(installed.record.status).toBe("installed");
  });

  it("a report from another check is refused: other commands than this run uses, or another omega version", async () => {
    const root = await pack();
    const doctor = await report(root, "doctor", "doctor.json");
    const evalReport = await report(root, "eval", "eval.json");
    // The pack's own doctor command is not the one the report ran.
    const other = await runJson(["plan", root, ...GATES, "--eval-command", "true", "--doctor-report", doctor, "--eval-report", evalReport, "--json"]);
    expect(other.plan.failedGates).toEqual(["doctor_passed"]);
    expect(other.checkIssues.join("\n")).toContain("other commands");
    const file = JSON.parse(await readFile(doctor, "utf8")) as Record<string, unknown>;
    await writeFile(doctor, JSON.stringify({ ...file, omegaVersion: "0.0.0-elsewhere" }), "utf8");
    const older = await runJson(["plan", root, ...GATES, ...COMMANDS, "--doctor-report", doctor, "--eval-report", evalReport, "--json"]);
    expect(older.plan.failedGates).toEqual(["doctor_passed"]);
    expect(older.checkIssues.join("\n")).toContain("another omega version");
  });
});

/**
 * The documented flow with no --doctor-command or --eval-command: `check` runs the pack's own default commands, then
 * `plan` and `install` take the two reports. A local pack's defaults are omega commands, so they run the omega on PATH;
 * here that is this checkout's built CLI.
 */
const OMEGA_BIN = fileURLToPath(new URL("../bin/omega.mjs", import.meta.url));
const OMEGA_DIST = fileURLToPath(new URL("../dist/index.js", import.meta.url));

// The default commands run the built CLI: build @omega/cli first (pnpm --filter @omega/cli build).
describe.skipIf(!existsSync(OMEGA_DIST))("check with the pack's own commands, then plan and install with the reports", () => {
  const PIN = ["--source-version", "git:4f2a9c1"];
  let omegaHome: string;
  let previous: { home: string | undefined; path: string | undefined };
  let tmp: string;

  beforeEach(async () => {
    previous = { home: process.env.OMEGA_HOME, path: process.env.PATH };
    omegaHome = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-defaults-home-"));
    tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-defaults-"));
    const bin = path.join(tmp, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "omega"), `#!/bin/sh\nexec "${process.execPath}" "${OMEGA_BIN}" "$@"\n`, "utf8");
    await chmod(path.join(bin, "omega"), 0o755);
    process.env.OMEGA_HOME = omegaHome;
    process.env.PATH = `${bin}${path.delimiter}${previous.path ?? ""}`;
  });

  afterEach(async () => {
    if (previous.home === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = previous.home;
    process.env.PATH = previous.path;
    await rm(omegaHome, { recursive: true, force: true });
    await rm(tmp, { recursive: true, force: true });
  });

  async function supportPack(): Promise<string> {
    const root = path.join(tmp, "support-pack");
    await writeSkill(root, "refunds/SKILL.md", REFUNDS);
    await writeSkill(root, "escalations/SKILL.md", ESCALATIONS);
    return root;
  }

  it("the default doctor and eval pass on a valid local pack, and plan and install accept their reports", async () => {
    const root = await supportPack();
    const doctorOut = path.join(tmp, "doctor.json");
    const evalOut = path.join(tmp, "eval.json");
    const doctor = await runJsonWithOutput(["check", root, ...PIN, "--doctor", "--out", doctorOut, "--json"]);
    expect(doctor.report.results.map((result) => [result.command, result.exitCode, result.stderr])).toEqual([["omega capability-packs doctor", 0, ""]]);
    expect(doctor.report.passed).toBe(true);
    const evalCheck = await runJsonWithOutput(["check", root, ...PIN, "--eval", "--out", evalOut, "--json"]);
    expect(evalCheck.report.results.map((result) => [result.command, result.exitCode, result.stderr])).toEqual([["omega capability-packs eval", 0, ""]]);
    expect(evalCheck.report.passed).toBe(true);

    const inspected = await runJsonWithOutput(["inspect", root, ...PIN, "--json"]);
    const gates = [
      ...PIN, "--expected-fingerprint", inspected.pack.integrity.fingerprint, "--permission-reviewed", "--memory-reviewed",
      "--doctor-report", doctorOut, "--eval-report", evalOut, "--rollback-ref", "rollback:support-pack-1.1"
    ];
    const planned = await runJsonWithOutput(["plan", root, ...gates, "--json"]);
    expect(planned.checkIssues).toEqual([]);
    expect(planned.plan.status).toBe("ready");
    const installed = await runJsonWithOutput([
      "install", root, ...gates, "--store", path.join(tmp, "installations.json"), "--journal", path.join(tmp, "journal.jsonl"),
      "--workspace", path.join(tmp, "workspace"), "--json"
    ]);
    expect(installed.installed).toBe(true);
    expect(installed.record.status).toBe("installed");
  }, 60_000);

  it("the default doctor and eval fail a pack whose skills cannot load, and say why", async () => {
    const root = await supportPack();
    // Two skills that claim the same trigger: an agent could not tell which one a request activates.
    await writeSkill(root, "escalations/SKILL.md", ESCALATIONS.replace("triggers: [escalate, manager]", "triggers: [refund, manager]"));
    const evalCheck = await runJsonWithOutput(["check", root, ...PIN, "--eval", "--out", path.join(tmp, "eval.json"), "--json"], 1);
    expect(evalCheck.report.passed).toBe(false);
    expect(evalCheck.report.results[0]!.stdout).toContain("refund");
    await writeSkill(root, "escalations/SKILL.md", "---\nname: escalations\ndescription: Escalate.\n---\n");
    const doctor = await runJsonWithOutput(["check", root, ...PIN, "--doctor", "--out", path.join(tmp, "doctor.json"), "--json"], 1);
    expect(doctor.report.passed).toBe(false);
    expect(doctor.report.results[0]!.stdout).toContain("escalations");
  }, 60_000);
});

const REFUNDS = `---
name: refunds
description: Decide refund requests under the store's refund policy.
version: 1.2.0
triggers: [refund, money back]
allowed-tools:
  - lookup_order
---
# Refunds

Refund an order within 30 days of delivery. After 30 days, offer store credit instead.
`;

const ESCALATIONS = `---
name: escalations
description: Hand a conversation to a person.
version: 1.2.0
triggers: [escalate, manager]
---
# Escalations

Hand the conversation to a person when the customer asks for a manager.
`;

interface CheckJson {
  readonly report: {
    readonly passed: boolean;
    readonly results: readonly { readonly command: string; readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }[];
  };
  readonly pack: { readonly integrity: { readonly fingerprint: string } };
}

async function runJsonWithOutput(args: string[], expectedCode = 0): Promise<CommandJson & CheckJson> {
  return (await runJson(args, expectedCode)) as CommandJson & CheckJson;
}

/** The `--json` fields these tests read from check, plan and install output. */
interface CommandJson {
  readonly plan: { readonly status: string; readonly failedGates: readonly string[] };
  readonly checkIssues: readonly string[];
  readonly installed: boolean;
  readonly commandReports: readonly { readonly label: string }[];
  readonly record: { readonly status: string };
  readonly report: { readonly passed: boolean };
}

async function runJson(args: string[], expectedCode = 0): Promise<CommandJson> {
  let stdout = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  try {
    await expect(capabilityPacksCommand(args)).resolves.toBe(expectedCode);
    return JSON.parse(stdout) as CommandJson;
  } finally {
    spy.mockRestore();
  }
}

async function writeSkill(root: string, relativePath: string, content: string): Promise<void> {
  const fullPath = path.join(root, relativePath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}
