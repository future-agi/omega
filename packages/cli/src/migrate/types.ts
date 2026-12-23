/**
 * 1-Command Zero-Friction Migrations (`omega migrate` / `/migrate`).
 *
 * Strictly read-only on all source competitor config files (Claude Code, OpenCode, Codex CLI,
 * Cursor, Windsurf, Gemini CLI, Claude Desktop, VS Code, LangGraph, CrewAI, Mem0, Composio). All target writes are atomic with a
 * timestamped backup under `.omega/backups/` for 1-click rollback.
 */

export type MigrationSourceId =
  | "claude-code"
  | "opencode"
  | "codex"
  | "cursor"
  | "windsurf"
  | "gemini-cli"
  | "claude-desktop"
  | "vscode"
  | "langgraph"
  | "crewai"
  | "mem0"
  | "composio";

export const ALL_MIGRATION_SOURCES: readonly MigrationSourceId[] = [
  "claude-code",
  "opencode",
  "codex",
  "cursor",
  "windsurf",
  "gemini-cli",
  "claude-desktop",
  "vscode",
  "langgraph",
  "crewai",
  "mem0",
  "composio"
] as const;

export interface DetectedInstruction {
  /** The person's own, from another tool's folder in their home. It never goes into a file of the project that git sees. */
  readonly own?: true;
  readonly sourceId: MigrationSourceId;
  readonly sourcePath: string;
  readonly displayPath: string;
  readonly title: string;
  readonly content: string;
  readonly chars: number;
  readonly lines: number;
}

export interface DetectedMcpServer {
  readonly sourceId: MigrationSourceId;
  readonly sourcePath: string;
  readonly name: string;
  readonly transport: "stdio" | "http" | "sse";
  /** The program only. Its arguments can hold a key, so they go to the person's own settings and nowhere else. */
  readonly command?: string;
  /** Scheme, host and port only, for the same reason. */
  readonly url?: string;
  /** Env var keys only (or `${VAR}` placeholders). Secret values are NEVER echoed or stored raw. */
  readonly envKeys: readonly string[];
  /** Masked env map suitable for `.omega/mcp.json` (`${ENV_VAR}` references, never raw literals). */
  readonly safeEnv: Readonly<Record<string, string>>;
  /** True when a file in the open folder names it, not the person's own settings. */
  readonly fromFolder?: boolean;
}

export interface DetectedRuleOrHook {
  readonly sourceId: MigrationSourceId;
  readonly sourcePath: string;
  readonly kind: "hook" | "rule" | "command" | "permission";
  readonly name: string;
  readonly summary: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface DetectedProviderPref {
  readonly sourceId: MigrationSourceId;
  readonly sourcePath: string;
  readonly provider?: string;
  readonly model?: string;
  readonly baseUrl?: string;
}

export interface DetectedFrameworkConfig {
  readonly sourceId: "langgraph" | "crewai" | "mem0" | "composio";
  readonly sourcePath: string;
  readonly displayPath: string;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface DetectedMigrationSource {
  readonly id: MigrationSourceId;
  readonly label: string;
  readonly detected: boolean;
  readonly files: readonly string[];
  readonly instructions: readonly DetectedInstruction[];
  readonly mcpServers: readonly DetectedMcpServer[];
  readonly rulesAndHooks: readonly DetectedRuleOrHook[];
  readonly providerPrefs: readonly DetectedProviderPref[];
  readonly frameworkConfigs: readonly DetectedFrameworkConfig[];
}

export interface MigrationDetectionReport {
  readonly workspaceRoot: string;
  readonly homeDir: string;
  readonly detectedAt: string;
  readonly sources: readonly DetectedMigrationSource[];
  readonly totalDetectedSources: number;
  readonly totalInstructions: number;
  readonly totalMcpServers: number;
  readonly totalRulesAndHooks: number;
  readonly totalProviderPrefs: number;
  readonly totalFrameworkConfigs: number;
  /** Settings files that are there but could not be read, each with where it is broken. */
  readonly warnings: readonly string[];
}

export interface MigrationMappingRow {
  readonly sourceId: MigrationSourceId;
  readonly sourceLabel: string;
  readonly category: "instructions" | "mcp" | "rules-hooks" | "provider-pref" | "framework";
  readonly fromDisplay: string;
  readonly toTarget: string;
  readonly detail: string;
}

export interface MigrationPlan {
  readonly workspaceRoot: string;
  readonly selectedSources: readonly MigrationSourceId[];
  readonly rows: readonly MigrationMappingRow[];
  readonly targetFiles: readonly string[];
  readonly instructions: readonly DetectedInstruction[];
  readonly mcpServers: readonly DetectedMcpServer[];
  readonly rulesAndHooks: readonly DetectedRuleOrHook[];
  readonly providerPref?: DetectedProviderPref;
  readonly frameworkConfigs: readonly DetectedFrameworkConfig[];
  readonly warnings?: readonly string[];
}

export interface MigrationBackupFileEntry {
  readonly relativePath: string;
  readonly existedBefore: boolean;
  readonly backupFile?: string;
  readonly sha256Before?: string;
  readonly sha256After?: string;
}

export interface MigrationBackupManifest {
  readonly version: 1;
  readonly backupId: string;
  readonly createdAt: string;
  readonly workspaceRoot: string;
  readonly sources: readonly MigrationSourceId[];
  readonly files: readonly MigrationBackupFileEntry[];
  readonly rolledBackAt?: string;
}

export interface MigrationApplyResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly backupId?: string;
  readonly backupDir?: string;
  readonly writtenFiles: readonly string[];
  readonly plan: MigrationPlan;
  readonly summary: string;
  readonly error?: string;
}

export interface MigrationRollbackResult {
  readonly ok: boolean;
  readonly backupId: string;
  readonly restoredFiles: readonly string[];
  readonly removedFiles: readonly string[];
  readonly missingBackupFiles?: readonly string[];
  readonly summary: string;
  readonly error?: string;
}
