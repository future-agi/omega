/**
 * LOCAL-AGENT IMPORT — read Codex's importable artifacts (read-only).
 *
 * Grounded layout (Codex):
 *   - config home:   `~/.codex/` (honors `$CODEX_HOME`, matching `connect/foreign-readers.ts` — but an
 *                    explicit `home` is an isolation boundary the ambient env must NOT redirect).
 *   - MCP servers:   `~/.codex/config.toml` `[mcp_servers.<name>]` tables (command / args / env).
 *                    Parsed with the dependency-free `toml-lite.ts`.
 *   - instructions:  `~/.codex/AGENTS.md`
 *   - model pref:    `~/.codex/config.toml` `model` (+ `model_provider`)
 *   - credentials:   `~/.codex/auth.json` — EXISTENCE only (the reuse read lives in
 *                    `connect/foreign-readers.ts`; this is a stat, never a value read).
 */
import path from "node:path";
import type { ScanFs } from "./scan-fs.js";
import { nodeScanFs } from "./scan-fs.js";
import { normalizeMcpServerMap, type McpReferenceContext } from "./mcp-normalize.js";
import { readInstructionFile } from "./read-helpers.js";
import { parseTomlLite, tomlString, type TomlTable } from "./toml-lite.js";
import type { AgentImportables, ImportedInstruction, ImportedMcpServer, ImportedModelPref } from "./types.js";

export interface CodexReadOptions {
  /** The home directory to resolve `~/.codex` under. An explicit home ignores ambient `$CODEX_HOME`. */
  readonly home: string;
  readonly fs?: ScanFs;
  /**
   * Ambient environment. `$CODEX_HOME` is honored ONLY when the caller did not pin `home` (an explicit
   * home is a caller-controlled isolation boundary), mirroring `readCodexCredential`.
   */
  readonly env?: Record<string, string | undefined>;
  /** Test seam: override whether `home` was explicitly pinned (defaults to true). */
  readonly homeExplicit?: boolean;
}

/** Resolve the Codex config directory, honoring `$CODEX_HOME` only for a non-pinned home. */
export function resolveCodexHome(options: CodexReadOptions): string {
  const explicit = options.homeExplicit ?? true;
  const ambient = explicit ? undefined : options.env?.CODEX_HOME?.trim();
  // `||` not `??`: a set-but-blank CODEX_HOME must fall through to the default (never a relative path).
  return ambient || path.join(options.home, ".codex");
}

/** Parse `~/.codex/config.toml` once (tolerant); shared by the MCP + model reads. */
function readConfigToml(fs: ScanFs, codexHome: string): TomlTable | undefined {
  const raw = fs.readFile(path.join(codexHome, "config.toml"));
  return raw === undefined ? undefined : parseTomlLite(raw);
}

/** Read the `[mcp_servers.*]` tables from a parsed config into normalized servers. */
export function readCodexMcpServers(fs: ScanFs, codexHome: string, context?: McpReferenceContext): ImportedMcpServer[] {
  const config = readConfigToml(fs, codexHome);
  // Codex uses `mcp_servers`; accept `mcpServers` too in case a config mixes spellings.
  const table = (config?.mcp_servers ?? config?.mcpServers) as unknown;
  return normalizeMcpServerMap(table, context);
}

/** Read `~/.codex/AGENTS.md` as a normalized instruction block. */
export function readCodexInstructions(fs: ScanFs, codexHome: string): ImportedInstruction[] {
  const instruction = readInstructionFile(fs, path.join(codexHome, "AGENTS.md"), "AGENTS.md");
  return instruction !== undefined ? [instruction] : [];
}

/** Read `model` (+ `model_provider`) from the parsed Codex config. */
export function readCodexModelPref(fs: ScanFs, codexHome: string): ImportedModelPref | undefined {
  const config = readConfigToml(fs, codexHome);
  if (config === undefined) {
    return undefined;
  }
  const model = tomlString(config, "model")?.trim() ?? "";
  if (model.length === 0) {
    return undefined;
  }
  const provider = tomlString(config, "model_provider")?.trim();
  return {
    model,
    ...(provider !== undefined && provider.length > 0 ? { provider } : {}),
    sourcePath: "config.toml"
  };
}

/** Full Codex importables bundle. */
export function readCodexImportables(options: CodexReadOptions): AgentImportables {
  const fs = options.fs ?? nodeScanFs();
  const codexHome = resolveCodexHome(options);
  const installed = fs.isDirectory(codexHome) || fs.isFile(path.join(codexHome, "config.toml"));
  const mcpServers = readCodexMcpServers(fs, codexHome, options.env === undefined ? undefined : { env: options.env, home: options.home, eitherTransport: false });
  const instructions = readCodexInstructions(fs, codexHome);
  const modelPref = readCodexModelPref(fs, codexHome);
  const credentials = fs.isNonEmptyFile(path.join(codexHome, "auth.json")) ? "present" : "none";
  return {
    id: "codex",
    displayName: "Codex",
    installed,
    configDir: codexHome,
    credentials,
    mcpServers,
    instructions,
    ...(modelPref !== undefined ? { modelPref } : {}),
    subagents: 0,
    warnings: []
  };
}
