/**
 * LOCAL-AGENT IMPORT — read Hermes Agent (`NousResearch/hermes-agent`) importable artifacts (read-only).
 *
 * Authoritative layout (verified against NousResearch/hermes-agent):
 *   - config home:   `$HERMES_HOME` (when home is not explicitly pinned) or `~/.hermes/`
 *   - MCP servers:   `<hermesHome>/config.yaml` (overrideable via `$HERMES_CONFIG` / `$HERMES_CONFIG_PATH`)
 *                    under root key `mcp_servers:` (snake_case), plus multi-profile configs under
 *                    `<hermesHome>/profiles/<profile>/config.yaml`, and legacy JSON fallbacks
 *                    `<hermesHome>/mcp.json` and `<hermesHome>/hermes-agent/mcp.json`.
 *   - instructions:  `SOUL.md`, `AGENTS.md`, `HERMES.md`, `memories/MEMORY.md`, `hermes-agent/AGENTS.md`
 *   - model pref:    `model` in `config.yaml`
 *   - credentials:   `auth.json`, `.env`, and `mcp-tokens/*.json` — EXISTENCE / STAT ONLY, NEVER read!
 *                    Foreign OAuth refresh tokens and `.env` secrets are NEVER silently copied or logged.
 */
import path from "node:path";
import type { ScanFs } from "./scan-fs.js";
import { nodeScanFs } from "./scan-fs.js";
import { normalizeMcpServerMap, type McpReferenceContext } from "./mcp-normalize.js";
import { readInstructionFile, readJsonFile } from "./read-helpers.js";
import { parseYamlLite } from "./yaml-mcp-lite.js";
import type {
  AgentImportables,
  ImportedInstruction,
  ImportedMcpServer,
  ImportedModelPref,
} from "./types.js";

export interface HermesReadOptions {
  /** The home directory to resolve `~/.hermes` under. An explicit home ignores ambient `$HERMES_HOME`. */
  readonly home: string;
  readonly fs?: ScanFs;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly workspaceRoot?: string;
  /** Override whether `home` was explicitly pinned (defaults to true). */
  readonly homeExplicit?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Resolve Hermes home dir, honoring `$HERMES_HOME` only when `home` is not explicitly pinned. */
export function resolveHermesHome(options: HermesReadOptions): string {
  const explicit = options.homeExplicit ?? true;
  const ambient = explicit ? undefined : options.env?.HERMES_HOME?.trim();
  return ambient || path.join(options.home, ".hermes");
}

/** Resolve the primary Hermes YAML config path (honoring `$HERMES_CONFIG`/`$HERMES_CONFIG_PATH` when not pinned). */
function resolvePrimaryConfigFiles(
  options: HermesReadOptions,
  hermesHome: string,
): readonly string[] {
  const explicit = options.homeExplicit ?? true;
  const out: string[] = [];
  if (!explicit) {
    const override = options.env?.HERMES_CONFIG?.trim() || options.env?.HERMES_CONFIG_PATH?.trim();
    if (override) out.push(override);
  }
  out.push(path.join(hermesHome, "config.yaml"));
  out.push(path.join(hermesHome, "config.yml"));
  return [...new Set(out)];
}

/** Extract the MCP server map from a parsed YAML/JSON config object (`mcp_servers` or `mcpServers`). */
function extractServerMap(doc: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(doc);
  if (rec === undefined) return undefined;
  return asRecord(rec.mcp_servers) ?? asRecord(rec.mcpServers);
}

/** Read Hermes MCP servers from `config.yaml`, named `profiles/<name>/config.yaml`, and legacy JSON files. */
export function readHermesMcpServers(
  fs: ScanFs,
  hermesHome: string,
  context?: McpReferenceContext,
  warnings: string[] = [],
  options?: Pick<HermesReadOptions, "env" | "homeExplicit">,
): ImportedMcpServer[] {
  const byName = new Map<string, ImportedMcpServer>();

  const addFromMap = (map: unknown, sourcePath: string, profile?: string): void => {
    for (const server of normalizeMcpServerMap(map, context)) {
      if (!byName.has(server.name)) {
        byName.set(server.name, {
          ...server,
          sourcePath,
          ...(profile !== undefined ? { profile } : {}),
        });
      }
    }
  };

  // 1) Primary YAML configs (`$HERMES_CONFIG` / `$HERMES_HOME/config.yaml` / `config.yml`)
  const primaryPaths = resolvePrimaryConfigFiles(
    {
      home: path.dirname(hermesHome),
      ...(options?.env !== undefined ? { env: options.env } : {}),
      ...(options?.homeExplicit !== undefined ? { homeExplicit: options.homeExplicit } : {}),
    },
    hermesHome,
  );
  for (const cfgPath of primaryPaths) {
    const raw = fs.readFile(cfgPath);
    if (raw === undefined) continue;
    const parsed = parseYamlLite(raw);
    addFromMap(extractServerMap(parsed), cfgPath);
  }

  // 2) Named multi-profile configs (`<hermesHome>/profiles/<profile>/config.yaml`)
  const profilesDir = path.join(hermesHome, "profiles");
  if (fs.isDirectory(profilesDir)) {
    const profileNames = [...fs.readDir(profilesDir)].sort();
    for (const profileName of profileNames) {
      if (profileName.startsWith(".")) continue;
      const profileDir = path.join(profilesDir, profileName);
      if (!fs.isDirectory(profileDir)) continue;
      for (const fileName of ["config.yaml", "config.yml"] as const) {
        const profileCfg = path.join(profileDir, fileName);
        const raw = fs.readFile(profileCfg);
        if (raw === undefined) continue;
        const parsed = parseYamlLite(raw);
        addFromMap(extractServerMap(parsed), profileCfg, profileName);
      }
    }
  }

  // 3) Legacy / auxiliary JSON configs (`mcp.json`, `hermes-agent/mcp.json`)
  for (const rel of ["mcp.json", path.join("hermes-agent", "mcp.json")] as const) {
    const jsonPath = path.join(hermesHome, rel);
    const parsed = readJsonFile(fs, jsonPath, warnings);
    if (parsed !== undefined) {
      addFromMap(extractServerMap(parsed), jsonPath);
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Read Hermes instruction files (SOUL.md, AGENTS.md, HERMES.md, memories/MEMORY.md). */
export function readHermesInstructions(fs: ScanFs, hermesHome: string): ImportedInstruction[] {
  const candidates: readonly [string, string][] = [
    ["SOUL.md", "SOUL.md"],
    ["AGENTS.md", "AGENTS.md"],
    ["HERMES.md", "HERMES.md"],
    [path.join("memories", "MEMORY.md"), "memories/MEMORY.md"],
    [path.join("hermes-agent", "AGENTS.md"), "hermes-agent/AGENTS.md"],
  ];
  const out: ImportedInstruction[] = [];
  for (const [rel, label] of candidates) {
    const found = readInstructionFile(fs, path.join(hermesHome, rel), label);
    if (found !== undefined) out.push(found);
  }
  return out;
}

/** Read model preference from `<hermesHome>/config.yaml` (never reads auth secrets). */
export function readHermesModelPref(fs: ScanFs, hermesHome: string): ImportedModelPref | undefined {
  for (const name of ["config.yaml", "config.yml"] as const) {
    const raw = fs.readFile(path.join(hermesHome, name));
    if (raw === undefined) continue;
    const parsed = parseYamlLite(raw);
    const modelVal = parsed.model;
    if (typeof modelVal === "string" && modelVal.trim().length > 0) {
      const provider =
        typeof parsed.provider === "string" && parsed.provider.trim().length > 0
          ? parsed.provider.trim()
          : undefined;
      return {
        model: modelVal.trim(),
        ...(provider !== undefined ? { provider } : {}),
        sourcePath: name,
      };
    }
    const modelObj = asRecord(modelVal);
    if (modelObj !== undefined) {
      const model =
        (typeof modelObj.default === "string" ? modelObj.default : undefined) ??
        (typeof modelObj.name === "string" ? modelObj.name : undefined);
      if (model !== undefined && model.trim().length > 0) {
        const provider =
          typeof modelObj.provider === "string" && modelObj.provider.trim().length > 0
            ? modelObj.provider.trim()
            : undefined;
        return {
          model: model.trim(),
          ...(provider !== undefined ? { provider } : {}),
          sourcePath: name,
        };
      }
    }
  }
  return undefined;
}

/** Stat-only check for Hermes persisted MCP OAuth token files (NEVER reads token file contents). */
export function hasHermesOAuthTokens(fs: ScanFs, hermesHome: string): boolean {
  const tokenDir = path.join(hermesHome, "mcp-tokens");
  if (!fs.isDirectory(tokenDir)) return false;
  return fs
    .readDir(tokenDir)
    .some((entry) => entry.endsWith(".json") && fs.isNonEmptyFile(path.join(tokenDir, entry)));
}

/** Full Hermes importables bundle (strictly read-only; credentials & OAuth tokens are stat-only). */
export function readHermesImportables(options: HermesReadOptions): AgentImportables {
  const fs = options.fs ?? nodeScanFs();
  const hermesHome = resolveHermesHome(options);
  const warnings: string[] = [];
  const installed =
    fs.isDirectory(hermesHome) ||
    fs.isFile(path.join(hermesHome, "config.yaml")) ||
    fs.isFile(path.join(hermesHome, "config.yml")) ||
    fs.isFile(path.join(hermesHome, "mcp.json"));

  const context: McpReferenceContext | undefined =
    options.env === undefined
      ? undefined
      : {
          env: options.env,
          home: options.home,
          ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
        };

  const mcpServers = readHermesMcpServers(fs, hermesHome, context, warnings, {
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.homeExplicit !== undefined ? { homeExplicit: options.homeExplicit } : {}),
  });
  const instructions = readHermesInstructions(fs, hermesHome);
  const modelPref = readHermesModelPref(fs, hermesHome);

  // Stat-only credential detection (never reads `.env`, `auth.json`, or `mcp-tokens/*.json`).
  const hasCreds =
    fs.isNonEmptyFile(path.join(hermesHome, "auth.json")) ||
    fs.isNonEmptyFile(path.join(hermesHome, ".env"));
  if (hasHermesOAuthTokens(fs, hermesHome)) {
    warnings.push(
      "OAuth tokens detected in Hermes mcp-tokens/ (never copied) — sign in separately via omega mcp login <name>.",
    );
  }

  return {
    id: "hermes",
    displayName: "Hermes",
    installed,
    configDir: hermesHome,
    credentials: hasCreds ? "present" : "none",
    mcpServers,
    instructions,
    ...(modelPref !== undefined ? { modelPref } : {}),
    subagents: 0,
    warnings,
  };
}
