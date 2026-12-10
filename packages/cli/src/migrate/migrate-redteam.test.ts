import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrationPlan, rollbackMigration } from "./apply.js";
import { migrateCommand } from "./command.js";
import { detectMigrationSources } from "./detect.js";
import { buildMigrationPlan } from "./plan.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(dir, 0o755);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("omega migrate red-team regressions (B-P0-01, B-P1-05, B-P1-12..14)", () => {
  it("B-P0-01: blocks path traversal in --backup-id and manifest relativePath/backupFile", async () => {
    const root = makeTempDir("omega-mig-trav-");
    const ws = path.join(root, "ws");
    const evilBackup = path.join(root, "evil_backup");
    mkdirSync(ws, { recursive: true });
    mkdirSync(evilBackup, { recursive: true });
    const victim = path.join(root, "VICTIM.txt");
    writeFileSync(victim, "DO_NOT_DELETE", "utf8");
    writeFileSync(
      path.join(evilBackup, "manifest.json"),
      JSON.stringify({
        version: 1,
        backupId: "evil",
        createdAt: "2026-01-01T00:00:00Z",
        workspaceRoot: ws,
        sources: ["claude-code"],
        files: [{ relativePath: "../VICTIM.txt", existedBefore: false }]
      }),
      "utf8"
    );

    const out: string[] = [];
    const err: string[] = [];
    const rc = await migrateCommand(
      ["rollback", "--backup-id", "../../../evil_backup", "--json"],
      {
        stdout: { write: (s) => (out.push(s), true) },
        stderr: { write: (s) => (err.push(s), true) },
        workspaceRoot: ws,
        env: { HOME: root }
      }
    );
    expect(rc).toBe(1);
    const parsed = JSON.parse(out.join("")) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("invalid_backup_id");
    expect(existsSync(victim)).toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("DO_NOT_DELETE");

    // Also test a valid backupId whose manifest tries to traverse relativePath or backupFile
    const insideBackupDir = path.join(ws, ".omega", "backups", "valid-id-1");
    mkdirSync(insideBackupDir, { recursive: true });
    writeFileSync(
      path.join(insideBackupDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        backupId: "valid-id-1",
        createdAt: "2026-01-01T00:00:00Z",
        workspaceRoot: ws,
        sources: ["claude-code"],
        files: [{ relativePath: "../VICTIM.txt", existedBefore: false }]
      }),
      "utf8"
    );
    const rb2 = rollbackMigration(ws, "valid-id-1");
    expect(rb2.ok).toBe(false);
    expect(rb2.error).toBe("unsafe_manifest_path");
    expect(existsSync(victim)).toBe(true);

    // Malicious backupFile pointing outside backupDir
    const insideBackupDir2 = path.join(ws, ".omega", "backups", "valid-id-2");
    mkdirSync(insideBackupDir2, { recursive: true });
    writeFileSync(
      path.join(insideBackupDir2, "manifest.json"),
      JSON.stringify({
        version: 1,
        backupId: "valid-id-2",
        createdAt: "2026-01-01T00:00:00Z",
        workspaceRoot: ws,
        sources: ["claude-code"],
        files: [{ relativePath: "OMEGA.md", existedBefore: true, backupFile: "../../../../VICTIM.txt" }]
      }),
      "utf8"
    );
    const rb3 = rollbackMigration(ws, "valid-id-2");
    expect(rb3.ok).toBe(false);
    expect(rb3.error).toBe("unsafe_manifest_path");
    expect(existsSync(path.join(ws, "OMEGA.md"))).toBe(false);
  });

  it("B-P1-12: refuses symlinked CLAUDE.md exfiltration and symlink target writes/deletes", () => {
    const root = makeTempDir("omega-mig-sym-");
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const secretFile = path.join(root, "SECRET.txt");
    writeFileSync(secretFile, "TOP_SECRET_OUTSIDE_99999", "utf8");
    symlinkSync(secretFile, path.join(ws, "CLAUDE.md"));

    const report = detectMigrationSources({ workspaceRoot: ws, homeDir: path.join(root, "home") });
    expect(report.totalInstructions).toBe(0);
    const plan = buildMigrationPlan(report);
    const applied = applyMigrationPlan(plan);
    expect(applied.writtenFiles).toEqual([]);
    expect(existsSync(path.join(ws, "OMEGA.md"))).toBe(false);

    // Also refuse writing through a symlinked OMEGA.md
    rmSync(path.join(ws, "CLAUDE.md"));
    writeFileSync(path.join(ws, "CLAUDE.md"), "# Safe Workspace Rule\n", "utf8");
    symlinkSync(secretFile, path.join(ws, "OMEGA.md"));
    const report2 = detectMigrationSources({ workspaceRoot: ws, homeDir: path.join(root, "home") });
    const plan2 = buildMigrationPlan(report2);
    const applied2 = applyMigrationPlan(plan2);
    expect(applied2.ok).toBe(false);
    expect(readFileSync(secretFile, "utf8")).toBe("TOP_SECRET_OUTSIDE_99999");
  });

  it("B-P1-13: emits valid JSON errors on read-only workspace apply and corrupted manifest rollback", async () => {
    const root = makeTempDir("omega-mig-ro-");
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "CLAUDE.md"), "# Rules\nAlways test.\n", "utf8");
    chmodSync(ws, 0o555);

    const outRo: string[] = [];
    const rcRo = await migrateCommand(["apply", "--json"], {
      stdout: { write: (s) => (outRo.push(s), true) },
      stderr: { write: () => true },
      workspaceRoot: ws,
      env: { HOME: path.join(root, "home") }
    });
    chmodSync(ws, 0o755);
    expect(rcRo).toBe(1);
    const parsedRo = JSON.parse(outRo.join("")) as { ok: boolean; error?: string };
    expect(parsedRo.ok).toBe(false);
    expect(parsedRo.error).toBeTruthy();

    // Corrupted manifest.json
    const corruptDir = path.join(ws, ".omega", "backups", "corrupt-1");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(path.join(corruptDir, "manifest.json"), "{truncated", "utf8");

    const outCorrupt: string[] = [];
    const rcCorrupt = await migrateCommand(["rollback", "--backup-id", "corrupt-1", "--json"], {
      stdout: { write: (s) => (outCorrupt.push(s), true) },
      stderr: { write: () => true },
      workspaceRoot: ws,
      env: { HOME: path.join(root, "home") }
    });
    expect(rcCorrupt).toBe(1);
    const parsedCorrupt = JSON.parse(outCorrupt.join("")) as { ok: boolean; error?: string };
    expect(parsedCorrupt.ok).toBe(false);
    expect(parsedCorrupt.error).toMatch(/corrupted_manifest/i);
  });

  it("B-P1-14: fails rollback cleanly without writing rolledBackAt when backup snapshot files are missing", async () => {
    const root = makeTempDir("omega-mig-missing-");
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "OMEGA.md"), "# Original OMEGA.md\n", "utf8");
    writeFileSync(path.join(ws, "CLAUDE.md"), "# Claude Rule\n", "utf8");

    const report = detectMigrationSources({ workspaceRoot: ws, homeDir: path.join(root, "home") });
    const plan = buildMigrationPlan(report);
    const applied = applyMigrationPlan(plan);
    expect(applied.ok).toBe(true);
    expect(applied.backupId).toBeTruthy();

    // Delete the snapshot file
    const snapshotDir = path.join(applied.backupDir!, "files");
    rmSync(snapshotDir, { recursive: true, force: true });

    const out: string[] = [];
    const rc = await migrateCommand(["rollback", "--backup-id", applied.backupId!, "--json"], {
      stdout: { write: (s) => (out.push(s), true) },
      stderr: { write: () => true },
      workspaceRoot: ws,
      env: { HOME: path.join(root, "home") }
    });
    expect(rc).toBe(1);
    const parsed = JSON.parse(out.join("")) as {
      ok: boolean;
      error?: string;
      missingBackupFiles?: string[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("missing_backup_files");
    expect(parsed.missingBackupFiles).toContain("OMEGA.md");

    // Verify rolledBackAt was NOT written to manifest.json
    const manifest = JSON.parse(
      readFileSync(path.join(applied.backupDir!, "manifest.json"), "utf8")
    ) as { rolledBackAt?: string };
    expect(manifest.rolledBackAt).toBeUndefined();
  });

  it("B-P1-05: unknown migrate subcommand with --json emits valid JSON on stdout", async () => {
    const root = makeTempDir("omega-mig-sub-");
    const out: string[] = [];
    const err: string[] = [];
    const rc = await migrateCommand(["plan", "--json"], {
      stdout: { write: (s) => (out.push(s), true) },
      stderr: { write: (s) => (err.push(s), true) },
      workspaceRoot: root,
      env: { HOME: root }
    });
    expect(rc).toBe(1);
    const parsed = JSON.parse(out.join("")) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/Unknown migrate subcommand/i);
  });
});
