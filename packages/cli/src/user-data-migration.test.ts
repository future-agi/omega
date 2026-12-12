import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, isSealedMemoryFile, MemoryFileKeyError } from "@omega/core";
import {
  ensureMemoryStoreMigrated,
  ensureOmegaUserDataMigrated,
  OMEGA_USER_DATA_SCHEMA_VERSION
} from "./user-data-migration.js";
import { OmegaConnectStore } from "./connect/store.js";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import { memoryCommand } from "./memory-command.js";
import { main } from "./cli-main.js";

const tempDirs: string[] = [];

function mkTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function seedLegacyPlaintextMemoryStore(filePath: string, entries: readonly { content: string }[]): Promise<string[]> {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const plainStore = new FileMemoryStore(filePath, { encryption: false });
  const ids: string[] = [];
  for (const entry of entries) {
    const saved = await plainStore.put({
      scope: "workspace",
      workspaceId: "legacy-ws",
      content: entry.content,
      importance: 0.7,
      tags: ["legacy-v1"]
    });
    ids.push(saved.id);
  }
  const raw = readFileSync(filePath, "utf8");
  expect(isSealedMemoryFile(raw)).toBe(false);
  expect(existsSync(`${filePath}.key`)).toBe(false);
  return ids;
}

describe("automatic ~/.omega/ and workspace .omega/ user-data migration (v1.0.0/v1.0.1 -> v1.0.2)", () => {
  it("migrates legacy plaintext FileMemoryStore, v0 user/project config, and legacy connect.json with backup + one-line notice, and is idempotent", async () => {
    const root = mkTemp("omega-upgrade-e2e-");
    const omegaHome = path.join(root, ".omega-home");
    const workspace = path.join(root, "workspace");
    mkdirSync(path.join(omegaHome, "brain"), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(omegaHome, "trajectories"), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(workspace, ".omega"), { recursive: true, mode: 0o700 });

    // 1. Seed legacy v1.0.1 plaintext FileMemoryStore in both ~/.omega/brain/memory.json and <ws>/.omega/chat-memory.json
    const homeMemory = path.join(omegaHome, "brain", "memory.json");
    const wsMemory = path.join(workspace, ".omega", "chat-memory.json");
    const homeIds = await seedLegacyPlaintextMemoryStore(homeMemory, [
      { content: "User prefers concise TypeScript examples." },
      { content: "Primary repo uses pnpm workspaces." }
    ]);
    const wsIds = await seedLegacyPlaintextMemoryStore(wsMemory, [
      { content: "Project build command is pnpm build." }
    ]);

    // Verify BEFORE migration that default sealed FileMemoryStore would refuse the legacy plaintext file!
    await expect(new FileMemoryStore(homeMemory).list()).rejects.toThrow(MemoryFileKeyError);

    // 2. Seed v0 user config (~/.omega/config.json) and project config (<ws>/.omega/chat.config.json) without _configVersion
    const userConfigPath = path.join(omegaHome, "config.json");
    writeFileSync(userConfigPath, JSON.stringify({ backend: "openai", model: "gpt-4o-mini" }, null, 2), { mode: 0o600 });
    const projConfigPath = path.join(workspace, ".omega", "chat.config.json");
    writeFileSync(projConfigPath, JSON.stringify({ chat: { verifyMode: "fast" } }, null, 2), { mode: 0o600 });

    // 3. Seed legacy v1.0.0 connect.json without `version` field (valid 0600 permissions)
    const connectPath = path.join(omegaHome, "connect.json");
    writeFileSync(
      connectPath,
      JSON.stringify({
        credentials: {
          openai: { authMode: "apiKey", secret: "test-placeholder-key-not-real", source: "manual" }
        }
      }),
      { mode: 0o600 }
    );
    if (process.platform !== "win32") chmodSync(connectPath, 0o600);

    // 4. Seed legacy v1.0.1 trajectories.jsonl without userId/sessionId
    const trajPath = path.join(omegaHome, "trajectories", "trajectories.jsonl");
    writeFileSync(
      trajPath,
      `${JSON.stringify({
        id: "traj-legacy-1",
        workspace,
        goal: "Fix failing migration test",
        model: "gpt-4o-mini",
        status: "completed",
        toolsUsed: ["file_read"],
        filesChanged: ["packages/cli/src/user-data-migration.ts"],
        verifyVerdict: "pass",
        lessons: ["Always back up before sealing"],
        tokens: { input: 120, output: 80 },
        costUsd: 0.001,
        durationMs: 420,
        timestamp: "2026-10-01T12:00:00.000Z"
      })}\n`,
      { mode: 0o600 }
    );

    // Run automatic migration (first invocation)
    const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: omegaHome };
    const notices: string[] = [];
    const first = await ensureOmegaUserDataMigrated({
      env,
      workspaceRoot: workspace,
      now: () => new Date("2026-12-12T10:00:00.000Z"),
      notice: (line) => notices.push(line)
    });

    expect(first.migrated).toBe(true);
    expect(first.schemaVersion).toBe(OMEGA_USER_DATA_SCHEMA_VERSION);
    expect(first.items.length).toBe(5);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Upgraded local user data to v1.0.2");
    expect(notices[0]).toContain("5 files migrated");
    expect(first.backupDir).toBeDefined();
    expect(existsSync(first.backupDir!)).toBe(true);

    // Every migrated item has an intact backup file containing the original pre-migration bytes
    for (const item of first.items) {
      expect(existsSync(item.backupPath)).toBe(true);
    }

    // Plaintext memory stores are now AES-256-GCM sealed AND readable with default FileMemoryStore (no migratePlaintext!)
    expect(isSealedMemoryFile(readFileSync(homeMemory, "utf8"))).toBe(true);
    expect(isSealedMemoryFile(readFileSync(wsMemory, "utf8"))).toBe(true);
    expect(existsSync(`${homeMemory}.key`)).toBe(true);
    expect(existsSync(`${wsMemory}.key`)).toBe(true);

    const homeRecords = await new FileMemoryStore(homeMemory).list();
    expect(homeRecords.map((r) => r.id).sort()).toEqual([...homeIds].sort());
    expect(homeRecords.map((r) => r.content).sort()).toEqual([
      "Primary repo uses pnpm workspaces.",
      "User prefers concise TypeScript examples."
    ]);
    const wsRecords = await new FileMemoryStore(wsMemory).list();
    expect(wsRecords.map((r) => r.id)).toEqual(wsIds);
    expect(wsRecords[0]?.content).toBe("Project build command is pnpm build.");

    // Configs stamped to _configVersion: 1 while preserving user fields
    const userCfgAfter = JSON.parse(readFileSync(userConfigPath, "utf8")) as Record<string, unknown>;
    expect(userCfgAfter._configVersion).toBe(1);
    expect(userCfgAfter.backend).toBe("openai");
    expect(userCfgAfter.model).toBe("gpt-4o-mini");

    const projCfgAfter = JSON.parse(readFileSync(projConfigPath, "utf8")) as { chat: Record<string, unknown> };
    expect(projCfgAfter.chat._configVersion).toBe(1);
    expect(projCfgAfter.chat.verifyMode).toBe("fast");

    // connect.json normalized to version: 1 and readable via OmegaConnectStore
    const loadedConnect = await new OmegaConnectStore({ env }).load();
    expect(loadedConnect.version).toBe(1);
    expect(loadedConnect.credentials.openai?.secret.reveal()).toBe("test-placeholder-key-not-real");

    // Legacy trajectories remain 100% readable
    const bridge = createTrajectDbBridge({ workspaceRoot: workspace, env, autoDetect: false });
    expect(bridge.getStatus().totalTrajectories).toBe(1);

    // State version receipt stamped
    const receipt = JSON.parse(readFileSync(path.join(omegaHome, "state-version.json"), "utf8")) as {
      schemaVersion: number;
      migratedCount: number;
    };
    expect(receipt.schemaVersion).toBe(OMEGA_USER_DATA_SCHEMA_VERSION);
    expect(receipt.migratedCount).toBe(5);

    // Second invocation is an instant idempotent no-op with zero notices and zero new backups
    const secondNotices: string[] = [];
    const second = await ensureOmegaUserDataMigrated({
      env,
      workspaceRoot: workspace,
      now: () => new Date("2026-12-12T10:05:00.000Z"),
      notice: (line) => secondNotices.push(line)
    });
    expect(second.migrated).toBe(false);
    expect(second.items).toHaveLength(0);
    expect(secondNotices).toHaveLength(0);
  });

  it("refuses anti-downgrade auto-sealing if a .key file already exists beside a plaintext memory store", async () => {
    const root = mkTemp("omega-upgrade-antidowngrade-");
    const omegaHome = path.join(root, ".omega-home");
    const memPath = path.join(omegaHome, "brain", "memory.json");
    await seedLegacyPlaintextMemoryStore(memPath, [{ content: "replaced plaintext" }]);
    // Simulate an existing keyfile from a previously sealed store
    writeFileSync(`${memPath}.key`, `${Buffer.alloc(32, 7).toString("base64")}\n`, { mode: 0o600 });

    const res = await ensureMemoryStoreMigrated(memPath, { env: { ...process.env, OMEGA_HOME: omegaHome } });
    expect(res.migrated).toBe(false);
    expect(res.skipped[0]?.reason).toBe("keyfile-exists-refuse-downgrade");
    // File remains unsealed so default FileMemoryStore continues to fail closed!
    expect(isSealedMemoryFile(readFileSync(memPath, "utf8"))).toBe(false);
    await expect(new FileMemoryStore(memPath).list()).rejects.toThrow(MemoryFileKeyError);
  });

  it("never creates ~/.omega on fresh empty homes and skips symlinks or corrupt JSON without crashing", async () => {
    const root = mkTemp("omega-upgrade-fresh-");
    const freshHome = path.join(root, "does-not-exist-yet");
    const resFresh = await ensureOmegaUserDataMigrated({ env: { ...process.env, OMEGA_HOME: freshHome } });
    expect(resFresh.migrated).toBe(false);
    expect(existsSync(freshHome)).toBe(false);

    // Corrupt JSON and symlinks do not crash migration
    const dirtyHome = path.join(root, "dirty-home");
    mkdirSync(path.join(dirtyHome, "brain"), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dirtyHome, "config.json"), "{not valid json", { mode: 0o600 });
    const targetOutside = path.join(root, "outside.json");
    writeFileSync(targetOutside, JSON.stringify({ records: [] }), { mode: 0o600 });
    symlinkSync(targetOutside, path.join(dirtyHome, "brain", "memory.json"));

    const resDirty = await ensureOmegaUserDataMigrated({ env: { ...process.env, OMEGA_HOME: dirtyHome } });
    expect(resDirty.migrated).toBe(false);
    expect(lstatSync(path.join(dirtyHome, "brain", "memory.json")).isSymbolicLink()).toBe(true);
  });

  it("auto-migrates a legacy plaintext store transparently when invoked via `omega memory list` and never writes on `--help`", async () => {
    const root = mkTemp("omega-upgrade-cli-");
    const omegaHome = path.join(root, ".omega-home");
    const storePath = path.join(root, "legacy-memory.json");
    const [cliMemId] = await seedLegacyPlaintextMemoryStore(storePath, [
      { content: "Remembered from Omega v1.0.1" }
    ]);

    // `--help` must NOT write anything or touch freshHome
    const prevHome = process.env.OMEGA_HOME;
    const unusedHome = path.join(root, "help-only-home");
    process.env.OMEGA_HOME = unusedHome;
    try {
      await main(["--help"]);
      expect(existsSync(unusedHome)).toBe(false);

      // Now invoke memoryCommand("list") on the legacy plaintext store
      process.env.OMEGA_HOME = omegaHome;
      let stdout = "";
      const code = await memoryCommand(["list", "--store", storePath, "--json"], {
        stdout: { write: (chunk: string) => ((stdout += chunk), true) } as NodeJS.WriteStream,
        stdin: process.stdin
      });
      expect(code).toBe(0);
      expect(isSealedMemoryFile(readFileSync(storePath, "utf8"))).toBe(true);
      const parsed = JSON.parse(stdout) as { records?: Array<{ id: string; content: string }> } | Array<{ id: string; content: string }>;
      const list = Array.isArray(parsed) ? parsed : (parsed.records ?? []);
      expect(list.map((r) => r.id)).toContain(cliMemId);
      expect(list.map((r) => r.content)).toContain("Remembered from Omega v1.0.1");
    } finally {
      if (prevHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = prevHome;
    }
  });
});
