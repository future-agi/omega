/**
 * LOCAL-AGENT IMPORT — read Cursor's importable artifacts (read-only).
 *
 * Grounded layout (Cursor):
 *   - config home:   `~/.cursor/`
 *   - MCP servers:   `~/.cursor/mcp.json` `mcpServers` (JSON map; same shape as Claude/Gemini).
 *   - instructions:  `~/.cursorrules` (the legacy global rules file). Newer Cursor also uses
 *                    `~/.cursor/rules/*.md(c)`, which we fold in when present so a user's global rules
 *                    still come across.
 *   - model pref:    not stored in a stable, machine-readable CLI file — DEFERRED (undefined).
 *   - credentials:   Cursor's auth is not a provider API key Omega reuses, so credentials are "none"
 *                    (there is nothing here for the Connect reuse path to import).
 */
import path from "node:path";
import type { ScanFs } from "./scan-fs.js";
import { nodeScanFs } from "./scan-fs.js";
import { normalizeMcpServerMap, type McpReferenceContext } from "./mcp-normalize.js";
import { readInstructionFile, readJsonFile } from "./read-helpers.js";
import type { AgentImportables, ImportedInstruction, ImportedMcpServer } from "./types.js";

export interface CursorReadOptions {
  /** The home directory to resolve `~/.cursor` and `~/.cursorrules` under. */
  readonly home: string;
  readonly fs?: ScanFs;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** What `${workspaceFolder}` stands for. */
  readonly workspaceRoot?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read `mcpServers` from `~/.cursor/mcp.json`. */
export function readCursorMcpServers(fs: ScanFs, home: string, context?: McpReferenceContext, warnings: string[] = []): ImportedMcpServer[] {
  const doc = asRecord(readJsonFile(fs, path.join(home, ".cursor", "mcp.json"), warnings));
  return doc === undefined ? [] : normalizeMcpServerMap(doc.mcpServers, context);
}

/** Read `~/.cursorrules` plus any `~/.cursor/rules/*.md(c)` as normalized instruction blocks. */
export function readCursorInstructions(fs: ScanFs, home: string): ImportedInstruction[] {
  const out: ImportedInstruction[] = [];
  const legacy = readInstructionFile(fs, path.join(home, ".cursorrules"), ".cursorrules");
  if (legacy !== undefined) {
    out.push(legacy);
  }
  const rulesDir = path.join(home, ".cursor", "rules");
  if (fs.isDirectory(rulesDir)) {
    for (const name of [...fs.readDir(rulesDir)].sort()) {
      const lower = name.toLowerCase();
      if (!lower.endsWith(".md") && !lower.endsWith(".mdc")) {
        continue;
      }
      const instruction = readInstructionFile(fs, path.join(rulesDir, name), path.join(".cursor", "rules", name));
      if (instruction !== undefined) {
        out.push(instruction);
      }
    }
  }
  return out;
}

/** Full Cursor importables bundle. */
export function readCursorImportables(options: CursorReadOptions): AgentImportables {
  const fs = options.fs ?? nodeScanFs();
  const home = options.home;
  const configDir = path.join(home, ".cursor");
  const installed = fs.isDirectory(configDir) || fs.isNonEmptyFile(path.join(home, ".cursorrules"));
  const warnings: string[] = [];
  const context = options.env === undefined ? undefined : { env: options.env, home, ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}) };
  const mcpServers = readCursorMcpServers(fs, home, context, warnings);
  const instructions = readCursorInstructions(fs, home);
  return {
    id: "cursor",
    displayName: "Cursor",
    installed,
    configDir,
    // Cursor auth is not a provider key Omega reuses — nothing for the Connect reuse path.
    credentials: "none",
    mcpServers,
    instructions,
    subagents: 0,
    warnings
  };
}
