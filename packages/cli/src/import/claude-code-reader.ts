/**
 * LOCAL-AGENT IMPORT — read Claude Code's importable artifacts (read-only).
 *
 * Grounded layout (Claude Code, macOS/Linux):
 *   - config home:   `~/.claude/`
 *   - MCP servers:   `~/.claude.json` (top-level `mcpServers` = the user-scope servers). Claude Code
 *                    also nests per-project servers under `projects["<path>"].mcpServers`; those are
 *                    folded in so a user who configured servers inside a project still sees them.
 *   - instructions:  `~/.claude/CLAUDE.md` (the global memory file)
 *   - model pref:    `~/.claude/settings.json` `model`
 *   - subagents:     `~/.claude/agents/*.md`
 *   - credentials:   `~/.claude/.credentials.json` — EXISTENCE only, never read. Omega never imports
 *                    a Claude Code login: `/import agents` reports a found one as the route
 *                    that runs Claude Code itself (`foundLoginHint` in `chat/auth-actions.ts`), and the
 *                    import plan maps Claude Code to no credential vendor. On macOS the token normally
 *                    lives in the Keychain, which is not probed; only the on-disk file is checked.
 *
 * Never reads a secret VALUE; credential detection is a stat.
 */
import path from "node:path";
import type { ScanFs } from "./scan-fs.js";
import { nodeScanFs } from "./scan-fs.js";
import { normalizeMcpServerMap, type McpReferenceContext } from "./mcp-normalize.js";
import { countAgentDefinitionFiles, readInstructionFile, readJsonFile } from "./read-helpers.js";
import type { AgentImportables, ImportedInstruction, ImportedMcpServer, ImportedModelPref } from "./types.js";

export interface ClaudeCodeReadOptions {
  /** The home directory to resolve `~/.claude` and `~/.claude.json` under. */
  readonly home: string;
  readonly fs?: ScanFs;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** With it, servers that belong to another project's folder stay there. */
  readonly workspaceRoot?: string;
  /** Set to false for user settings imports. Only the MCP bridge handles workspace servers here. */
  readonly includeWorkspaceMcp?: boolean;
}

/** `~/.claude.json` names a project by its path, on Windows with forward slashes. */
function sameFolder(a: string, b: string): boolean {
  const plain = (folder: string): string => path.resolve(folder).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? plain(a).toLowerCase() === plain(b).toLowerCase() : plain(a) === plain(b);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** True when `sourcePath` points to a workspace-local `.mcp.json` file (`fromFolder: true`). */
export function isWorkspaceProjectMcpPath(
  sourcePath: string | undefined,
  workspaceRoot?: string,
): boolean {
  if (sourcePath === undefined || sourcePath.trim() === "") return false;
  if (path.basename(sourcePath) !== ".mcp.json") return false;
  if (workspaceRoot === undefined || workspaceRoot.trim() === "") return true;
  return sameFolder(path.dirname(sourcePath), workspaceRoot);
}

/** Read the user-scope + per-project `mcpServers` from `~/.claude.json`, de-duplicated by server name. */
export function readClaudeCodeMcpServers(
  fs: ScanFs,
  home: string,
  context?: McpReferenceContext,
  warnings: string[] = [],
  includeWorkspaceMcp = true
): ImportedMcpServer[] {
  const workspaceRoot = context?.workspaceRoot;
  const byName = new Map<string, ImportedMcpServer>();
  const addServer = (server: ImportedMcpServer, sourcePath: string): void => {
    if (!byName.has(server.name)) {
      byName.set(server.name, { ...server, sourcePath });
    }
  };
  const claudeJsonPath = path.join(home, ".claude.json");
  const doc = asRecord(readJsonFile(fs, claudeJsonPath, warnings));
  if (doc !== undefined) {
    for (const server of normalizeMcpServerMap(doc.mcpServers, context)) {
      addServer(server, claudeJsonPath);
    }
  }
  // Claude Code also supports user-level `mcpServers` in `~/.claude/settings.json`.
  const settingsPath = path.join(home, ".claude", "settings.json");
  const settingsDoc = asRecord(readJsonFile(fs, settingsPath, warnings));
  if (settingsDoc !== undefined) {
    for (const server of normalizeMcpServerMap(settingsDoc.mcpServers, context)) {
      addServer(server, settingsPath);
    }
  }
  const projects = asRecord(doc?.projects);
  if (projects !== undefined) {
    for (const [folder, projectCfg] of Object.entries(projects)) {
      const rec = asRecord(projectCfg);
      if (rec === undefined) {
        continue;
      }
      if (workspaceRoot !== undefined && !sameFolder(folder, workspaceRoot)) {
        continue;
      }
      for (const server of normalizeMcpServerMap(rec.mcpServers, context)) {
        // User-scope servers win over project duplicates (first-write-wins on the same name).
        addServer(server, claudeJsonPath);
      }
    }
  }
  // Standard Claude Code project-level `.mcp.json` in the active workspace root (fromFolder: never auto-fills shell secrets).
  if (includeWorkspaceMcp && workspaceRoot !== undefined) {
    const projectMcpPath = path.join(workspaceRoot, ".mcp.json");
    const projectMcpDoc = asRecord(readJsonFile(fs, projectMcpPath, warnings));
    if (projectMcpDoc !== undefined) {
      const projectCtx = context !== undefined ? { ...context, fromFolder: true } : undefined;
      for (const server of normalizeMcpServerMap(projectMcpDoc.mcpServers, projectCtx)) {
        addServer(server, projectMcpPath);
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Read `~/.claude/CLAUDE.md` as a normalized instruction block. */
export function readClaudeCodeInstructions(fs: ScanFs, home: string): ImportedInstruction[] {
  const instruction = readInstructionFile(fs, path.join(home, ".claude", "CLAUDE.md"), ".claude/CLAUDE.md");
  return instruction !== undefined ? [instruction] : [];
}

/** Read the active model from `~/.claude/settings.json` (`model`), when present. */
export function readClaudeCodeModelPref(fs: ScanFs, home: string, warnings: string[] = []): ImportedModelPref | undefined {
  const settings = asRecord(readJsonFile(fs, path.join(home, ".claude", "settings.json"), warnings));
  const model = settings !== undefined && typeof settings.model === "string" ? settings.model.trim() : "";
  if (model.length === 0) {
    return undefined;
  }
  return { model, provider: "anthropic", sourcePath: ".claude/settings.json" };
}

/** Full Claude Code importables bundle. */
export function readClaudeCodeImportables(options: ClaudeCodeReadOptions): AgentImportables {
  const fs = options.fs ?? nodeScanFs();
  const home = options.home;
  const configDir = path.join(home, ".claude");
  const installed = fs.isDirectory(configDir) || fs.isFile(path.join(home, ".claude.json"));
  const warnings: string[] = [];
  const context = options.env === undefined ? undefined : { env: options.env, home, ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}) };
  const mcpServers = readClaudeCodeMcpServers(fs, home, context, warnings, options.includeWorkspaceMcp);
  const instructions = readClaudeCodeInstructions(fs, home);
  const modelPref = readClaudeCodeModelPref(fs, home, warnings);
  const subagents = countAgentDefinitionFiles(fs, path.join(configDir, "agents"));
  const credentials = fs.isNonEmptyFile(path.join(configDir, ".credentials.json")) ? "present" : "none";
  return {
    id: "claude-code",
    displayName: "Claude Code",
    installed,
    configDir,
    credentials,
    mcpServers,
    instructions,
    ...(modelPref !== undefined ? { modelPref } : {}),
    subagents,
    warnings
  };
}
