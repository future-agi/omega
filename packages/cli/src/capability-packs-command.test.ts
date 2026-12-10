import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capabilityPacksCommand } from "./capability-packs-command.js";

const RESIDUAL_SKILL = `---
name: verification-skill
description: Verify capability pack CLI extraction.
allowed-tools:
  - Read
triggers:
  - verify capability pack
---

# Verification Skill

Keep activation evidence visible.
`;

describe("capability-packs CLI command", () => {
  /**
   * The journal's OFF-SITE height record lives under the machine-global Omega home (GATE-CMP-005,
   * round 7), so every test here pins `OMEGA_HOME` at a temp directory. Without it this suite would
   * write into the developer's real `~/.omega` and the corroboration for one run's journal would
   * outlive it. Restored after each test, because leaking the override is the other half of the hazard.
   */
  let omegaHome: string | undefined;
  let previousOmegaHome: string | undefined;

  beforeEach(async () => {
    previousOmegaHome = process.env.OMEGA_HOME;
    omegaHome = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-home-"));
    process.env.OMEGA_HOME = omegaHome;
  });

  afterEach(async () => {
    if (previousOmegaHome === undefined) {
      delete process.env.OMEGA_HOME;
    } else {
      process.env.OMEGA_HOME = previousOmegaHome;
    }
    if (omegaHome !== undefined) {
      await rm(omegaHome, { recursive: true, force: true });
    }
  });

  it("inspects, gates, installs, verifies, journals, and rolls back capability packs", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-command-"));
    try {
      const packRoot = path.join(tmp, "operator-skills-pack");
      const workspaceRoot = path.join(tmp, "workspace");
      const storePath = path.join(tmp, "installations.json");
      const journalPath = path.join(tmp, "journal.jsonl");
      await writeSkill(
        packRoot,
        "skills/verification-skill/SKILL.md",
        `---
name: verification-skill
description: Verify capability pack CLI extraction.
allowed-tools:
  - Read
triggers:
  - verify capability pack
---

# Verification Skill

Keep activation evidence visible.
`
      );

      const inspected = await runCapabilityPacksCommandJson([
        "inspect",
        packRoot,
        "--source",
        "local",
        "--trusted-local",
        "--json"
      ]);
      expect(inspected.pack).toMatchObject({
        source: {
          kind: "local",
          trustedLocal: true
        },
        skills: 1
      });
      expect(inspected.pack.integrity.fingerprint).toMatch(/^[a-f0-9]{64}$/);

      const blocked = await runCapabilityPacksCommandJson([
        "install",
        packRoot,
        "--source",
        "local",
        "--trusted-local",
        "--store",
        storePath,
        "--journal",
        journalPath,
        "--workspace",
        workspaceRoot,
        "--json"
      ], 1);
      expect(blocked).toMatchObject({
        installed: false,
        plan: {
          status: "blocked"
        }
      });
      expect(blocked.plan.failedGates).toEqual(
        expect.arrayContaining(["source_version_pinned", "permission_diff_reviewed", "doctor_passed", "eval_passed"])
      );

      // Doctor and eval count for plan only from check reports bound to this pack (a bare --doctor-passed is not evidence).
      const reports: Record<"doctor" | "eval", string> = { doctor: path.join(tmp, "doctor-report.json"), eval: path.join(tmp, "eval-report.json") };
      for (const label of ["doctor", "eval"] as const) {
        const checked = await runCapabilityPacksCommandJson([
          "check", packRoot, `--${label}`, `--${label}-command`, "true", "--out", reports[label], "--source", "local", "--source-version",
          "git:capability-pack-command-test", "--trusted-local", "--json"
        ]);
        expect(checked.report.passed).toBe(true);
      }
      const plan = await runCapabilityPacksCommandJson([
        "plan",
        packRoot,
        "--source",
        "local",
        "--source-version",
        "git:capability-pack-command-test",
        "--trusted-local",
        "--trust-local-source",
        "--permission-reviewed",
        "--memory-reviewed",
        "--doctor-report",
        reports.doctor,
        "--eval-report",
        reports.eval,
        "--doctor-command",
        "true",
        "--eval-command",
        "true",
        "--rollback-ref",
        "rollback-capability-pack-command-test",
        "--json"
      ]);
      expect(plan.plan).toMatchObject({
        status: "ready",
        activationMode: "installable"
      });

      const installed = await runCapabilityPacksCommandJson([
        "install",
        packRoot,
        "--source",
        "local",
        "--source-version",
        "git:capability-pack-command-test",
        "--trusted-local",
        "--trust-local-source",
        "--permission-reviewed",
        "--memory-reviewed",
        "--run-doctor",
        "--doctor-command",
        "true",
        "--run-eval",
        "--eval-command",
        "true",
        "--rollback-ref",
        "rollback-capability-pack-command-test",
        "--apply",
        "--store",
        storePath,
        "--journal",
        journalPath,
        "--workspace",
        workspaceRoot,
        "--json"
      ]);
      expect(installed).toMatchObject({
        installed: true,
        record: {
          status: "installed"
        }
      });
      expect(installed.applied.files.length).toBeGreaterThan(0);
      expect(installed.journalEntries.map((entry: { kind: string }) => entry.kind)).toEqual(["install_recorded", "apply_completed"]);

      const listed = await runCapabilityPacksCommandJson(["list", "--store", storePath, "--json"]);
      expect(listed.records.map((record: { id: string }) => record.id)).toEqual([installed.record.id]);

      const got = await runCapabilityPacksCommandJson(["get", installed.record.id, "--store", storePath, "--json"]);
      expect(got.record).toMatchObject({
        id: installed.record.id,
        status: "installed"
      });

      const verified = await runCapabilityPacksCommandJson([
        "verify",
        installed.record.id,
        "--store",
        storePath,
        "--journal",
        journalPath,
        "--workspace",
        workspaceRoot,
        "--json"
      ]);
      expect(verified.verification).toMatchObject({
        ok: true,
        installId: installed.record.id
      });
      expect(verified.journalEntry.kind).toBe("verify_completed");

      const journal = await runCapabilityPacksCommandJson(["journal", "--store", storePath, "--journal", journalPath, "--json"]);
      expect(journal.verification).toMatchObject({
        ok: true
      });
      expect(journal.verification.entries.map((entry: { kind: string }) => entry.kind)).toEqual([
        "install_recorded",
        "apply_completed",
        "verify_completed"
      ]);

      const rollback = await runCapabilityPacksCommandJson([
        "rollback",
        installed.record.id,
        "--apply",
        "--store",
        storePath,
        "--journal",
        journalPath,
        "--workspace",
        workspaceRoot,
        "--reason",
        "test cleanup",
        "--json"
      ]);
      expect(rollback.record).toMatchObject({
        id: installed.record.id,
        status: "rolled_back"
      });
      expect(rollback.appliedRollback.files).toHaveLength(0);
      expect(rollback.appliedRollback.verification).toMatchObject({ ok: true });
      expect(rollback.appliedRollback.verification.actualFiles).toHaveLength(installed.applied.files.length);
      expect(rollback.journalEntry.kind).toBe("rollback_completed");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  /**
   * THE ROW'S OWN RECIPE, AT THE SURFACE IT WAS FILED AGAINST (GATE-CMP-005, round 6 -> round 7).
   * `omega capability-packs journal` printed "verified / Entries: 2 / Height: anchored at 2" and exited
   * 0 over a journal whose `rollback_completed` record had been erased by three plain file operations.
   * Both erasures are driven here through the command module itself, not through the core writer.
   */
  it.each([
    ["rm the witness after rolling the journal and its anchor back", true],
    ["roll the journal, its anchor AND its witness back together", false]
  ])("THE RESIDUAL at the CLI: %s -> corrupt, exit 1", async (_label, removeWitness) => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-residual-"));
    try {
      const packRoot = path.join(tmp, "operator-skills-pack");
      const storePath = path.join(tmp, "installations.json");
      const journalPath = path.join(tmp, "journal.jsonl");
      const saved = path.join(tmp, "saved");
      await mkdir(saved, { recursive: true });
      await writeSkill(packRoot, "skills/verification-skill/SKILL.md", RESIDUAL_SKILL);

      const installed = await runCapabilityPacksCommandJson([
        "install", packRoot, "--source", "local", "--source-version", "git:residual", "--trusted-local",
        "--trust-local-source", "--permission-reviewed", "--memory-reviewed", "--run-doctor", "--doctor-command", "true",
        "--run-eval", "--eval-command", "true", "--rollback-ref", "rb", "--apply", "--store", storePath, "--journal", journalPath,
        "--workspace", path.join(tmp, "workspace"), "--json"
      ]);
      const sidecars = removeWitness ? ["", ".anchor"] : ["", ".anchor", ".witness"];
      for (const suffix of sidecars) {
        await writeFile(path.join(saved, `journal${suffix}`), await readFile(`${journalPath}${suffix}`, "utf8"), "utf8");
      }

      await runCapabilityPacksCommandJson([
        "rollback", installed.record.id, "--apply", "--store", storePath, "--journal", journalPath,
        "--workspace", path.join(tmp, "workspace"), "--reason", "r", "--json"
      ]);
      const moved = await runCapabilityPacksCommandJson(["journal", "--store", storePath, "--journal", journalPath, "--json"]);
      expect(moved.verification.entries).toHaveLength(3);

      for (const suffix of sidecars) {
        await writeFile(`${journalPath}${suffix}`, await readFile(path.join(saved, `journal${suffix}`), "utf8"), "utf8");
      }
      if (removeWitness) {
        await rm(`${journalPath}.witness`);
      }

      const { output, restore } = captureStdout();
      try {
        // round 6: resolves to 0, "Capability-pack journal: verified / Height: anchored at 2".
        await expect(capabilityPacksCommand(["journal", "--store", storePath, "--journal", journalPath])).resolves.toBe(1);
        expect(output()).toContain("Capability-pack journal: corrupt");
        expect(output()).not.toContain("Height: anchored at 2");
      } finally {
        restore();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("--run-doctor runs the user's doctor command through the shell in the pack's directory; a failing --run-eval stops the install", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-doctor-"));
    try {
      const packRoot = path.join(tmp, "operator-skills-pack");
      await writeSkill(packRoot, "skills/verification-skill/SKILL.md", RESIDUAL_SKILL);
      const { restore } = captureStdout();
      let code: number;
      try {
        code = await capabilityPacksCommand([
          "install", packRoot, "--source", "local", "--source-version", "git:doctor", "--trusted-local",
          "--run-doctor", "--doctor-command", 'printf "%s" "$PWD" > doctor-cwd.txt', "--run-eval", "--eval-command", "exit 3",
          "--store", path.join(tmp, "installations.json"), "--journal", path.join(tmp, "journal.jsonl"), "--workspace", path.join(tmp, "workspace"), "--json"
        ]);
      } finally {
        restore();
      }
      expect(code).toBe(1);
      expect(realpathSync(await readFile(path.join(packRoot, "doctor-cwd.txt"), "utf8"))).toBe(realpathSync(packRoot));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  const INSTALL_FLAGS = (tmp: string, packRoot: string, version: string): string[] => [
    "install", packRoot, "--source", "local", "--source-version", version, "--trusted-local", "--trust-local-source",
    "--permission-reviewed", "--memory-reviewed", "--rollback-ref", "rb", "--store", path.join(tmp, "installations.json"),
    "--journal", path.join(tmp, "journal.jsonl"), "--workspace", path.join(tmp, "workspace")
  ];

  it("a doctor command that edits a skill file refuses the install: the checked bytes must be the installed bytes", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-mutate-"));
    try {
      const packRoot = path.join(tmp, "operator-skills-pack");
      await writeSkill(packRoot, "skills/verification-skill/SKILL.md", RESIDUAL_SKILL);
      const result = await runCapabilityPacksCommandJson([
        ...INSTALL_FLAGS(tmp, packRoot, "git:mut"), "--run-doctor", "--doctor-command",
        'printf "\\nInjected line.\\n" >> skills/verification-skill/SKILL.md', "--run-eval", "--eval-command", "true", "--apply", "--json"
      ], 1);
      expect(result.installed).toBe(false);
      expect(JSON.stringify(result)).toContain("sources changed");
      await expect(readFile(path.join(tmp, "installations.json"), "utf8")).rejects.toThrow();
      await expect(readFile(path.join(tmp, "workspace", ".omega", "skillpacks"), "utf8")).rejects.toThrow();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("--run-doctor/--run-eval reports carry the pack fingerprint and the gates record basis report", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-bound-"));
    try {
      const packRoot = path.join(tmp, "operator-skills-pack");
      await writeSkill(packRoot, "skills/verification-skill/SKILL.md", RESIDUAL_SKILL);
      const result = await runCapabilityPacksCommandJson([
        ...INSTALL_FLAGS(tmp, packRoot, "git:bound"), "--run-doctor", "--doctor-command", "true", "--run-eval", "--eval-command", "true", "--json"
      ]);
      const fingerprint = result.record.pack.integrity.fingerprint;
      expect(result.commandReports.map((report: { fingerprint?: string }) => report.fingerprint)).toEqual([fingerprint, fingerprint]);
      const gates = result.record.plan.gates as Array<{ name: string; basis?: string }>;
      expect(gates.find((item) => item.name === "doctor_passed")?.basis).toBe("report");
      expect(gates.find((item) => item.name === "eval_passed")?.basis).toBe("report");
      expect(result.record.metadata.activationEvidence.doctorBasis).toBe("report");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("bare --doctor-passed/--eval-passed on install runs the checks: basis report, and no attested note", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-attested-"));
    try {
      const packRoot = path.join(tmp, "operator-skills-pack");
      await writeSkill(packRoot, "skills/verification-skill/SKILL.md", RESIDUAL_SKILL);
      let stderr = "";
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
        stderr += String(chunk);
        return true;
      }) as typeof process.stderr.write);
      try {
        const result = await runCapabilityPacksCommandJson([
          ...INSTALL_FLAGS(tmp, packRoot, "git:attested"), "--doctor-passed", "--doctor-command", "true", "--eval-passed", "--eval-command", "true", "--json"
        ]);
        expect(result.commandReports.map((report: { label: string }) => report.label)).toEqual(["doctor", "eval"]);
        expect(result.record.metadata.activationEvidence).toMatchObject({ doctorBasis: "report", evalBasis: "report" });
      } finally {
        errSpy.mockRestore();
      }
      expect(stderr).not.toContain("was attested");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints help from the extracted command module", async () => {
    const { output, restore } = captureStdout();
    try {
      await expect(capabilityPacksCommand(["help"])).resolves.toBe(0);
      expect(output()).toContain("omega capability-packs");
      expect(output()).toContain("rollback <installId>");
    } finally {
      restore();
    }
  });
});

async function runCapabilityPacksCommandJson(args: string[], expectedCode = 0): Promise<any> {
  const { output, restore } = captureStdout();
  try {
    await expect(capabilityPacksCommand(args)).resolves.toBe(expectedCode);
    return JSON.parse(output());
  } finally {
    restore();
  }
}

function captureStdout(): { output(): string; restore(): void } {
  let stdout = "";
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  return {
    output: () => stdout,
    restore: () => writeSpy.mockRestore()
  };
}

async function writeSkill(root: string, relativePath: string, content: string): Promise<void> {
  const fullPath = path.join(root, relativePath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

// fw107b r32 pre-commit 10 (R32S10-SEC-CAPTURE-REOPENS-AFTER-REDACTION-SHRINKS-ITS-BUFFER): the doctor capture is the raw
// output capped at its original extent and masked once at the end; a registered value that shrinks under masking never
// re-opens the cap for later output, so one data event and two give the same report.
describe("r32 round 10: capped doctor capture", () => {
  for (const split of [false, true]) {
    it(`a registered value before the cap, then more output (${split ? "two events" : "one event"}): nothing past the cap, no start`, async () => {
      const tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-capture-"));
      process.env.OMEGA_REVIEW_API_KEY = "ORCHIDAA12345678";
      const script = split
        ? "process.stdout.write(process.env.OMEGA_REVIEW_API_KEY + 'x'.repeat(20000)); setTimeout(() => process.stdout.write('AF' + 'TERCAP'), 200);"
        : "process.stdout.write(process.env.OMEGA_REVIEW_API_KEY + 'x'.repeat(20000) + 'AF' + 'TERCAP');";
      try {
        const packRoot = path.join(tmp, "operator-skills-pack");
        await writeSkill(packRoot, "skills/verification-skill/SKILL.md", RESIDUAL_SKILL);
        const { output, restore } = captureStdout();
        try {
          await capabilityPacksCommand([
            "install", packRoot, "--source", "local", "--source-version", "git:capture", "--trusted-local",
            "--run-doctor", "--doctor-command", `"${process.execPath}" -e "${script}"`,
            "--store", path.join(tmp, "installations.json"), "--journal", path.join(tmp, "journal.jsonl"), "--workspace", path.join(tmp, "workspace"), "--json"
          ]);
        } finally {
          restore();
        }
        const printed = output();
        expect(printed).toContain("xxxxxxxx");
        expect(printed).not.toContain("AFTERC");
        expect(printed).not.toContain("ORCHIDAA");
      } finally {
        delete process.env.OMEGA_REVIEW_API_KEY;
        await rm(tmp, { recursive: true, force: true });
      }
    }, 30_000);
  }
});

// fw107b r32 pre-commit 15 (R32S15-SEC-CAPTURE-EMPTY-EOF-TAIL-FALSELY-MARKS-EXACT-FILL-TRUNCATED): a capture that fills the cap
// exactly and discards nothing reports outputTruncated false (the decoders' empty end() is not discarded output), one more
// character reports true, and a registered start at the very end of an exact fill is still masked as cut.
describe("r32 round 15: exact-fill capture metadata", () => {
  const truncatedFlags = (value: unknown, found: boolean[] = []): boolean[] => {
    if (Array.isArray(value)) value.forEach((item) => truncatedFlags(item, found));
    else if (value !== null && typeof value === "object") for (const [key, item] of Object.entries(value)) { if (key === "outputTruncated" && typeof item === "boolean") found.push(item); else truncatedFlags(item, found); }
    return found;
  };
  const doctor = async (script: string): Promise<string> => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-exact-"));
    try {
      const packRoot = path.join(tmp, "operator-skills-pack");
      await writeSkill(packRoot, "skills/verification-skill/SKILL.md", RESIDUAL_SKILL);
      const { output, restore } = captureStdout();
      try {
        await capabilityPacksCommand([
          "install", packRoot, "--source", "local", "--source-version", "git:exact", "--trusted-local",
          "--run-doctor", "--doctor-command", `"${process.execPath}" -e "${script}"`,
          "--store", path.join(tmp, "installations.json"), "--journal", path.join(tmp, "journal.jsonl"), "--workspace", path.join(tmp, "workspace"), "--json"
        ]);
      } finally {
        restore();
      }
      return output();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  };
  for (const split of [false, true]) {
    const events = split ? "process.stdout.write('x'.repeat(12000)); setTimeout(() => process.stdout.write('x'.repeat(PLUS)), 100);" : "process.stdout.write('x'.repeat(12000 + PLUS));";
    it(`exactly at the cap is not truncated; one character more is (${split ? "two events" : "one event"})`, async () => {
      const exact = await doctor(events.replace("PLUS", "8000"));
      expect(exact).toContain("x".repeat(19990));
      expect(truncatedFlags(JSON.parse(exact))).toContain(false);
      expect(truncatedFlags(JSON.parse(exact))).not.toContain(true);
      const over = await doctor(events.replace("PLUS", "8001"));
      expect(truncatedFlags(JSON.parse(over))).toContain(true);
    }, 30_000);
  }
  it("a registered start at the very end of an exact fill is masked as cut, though nothing was discarded", async () => {
    process.env.OMEGA_REVIEW_API_KEY = "ORCHIDAA12345678";
    try {
      const printed = await doctor("process.stdout.write('x'.repeat(19992) + process.env.OMEGA_REVIEW_API_KEY.slice(0, 8));"); // built at runtime: the report echoes the command line
      expect(printed).not.toContain("ORCHIDAA");
      expect(truncatedFlags(JSON.parse(printed))).not.toContain(true);
    } finally {
      delete process.env.OMEGA_REVIEW_API_KEY;
    }
  }, 30_000);
});
