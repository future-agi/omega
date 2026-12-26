/**
 * LOCAL-AGENT IMPORT — read Gemini CLI's importable artifacts (read-only).
 *
 * Grounded layout (Gemini CLI):
 *   - config home:   `~/.gemini/`
 *   - MCP servers:   `~/.gemini/settings.json` `mcpServers` (JSON map; supports stdio `command` and
 *                    remote `httpUrl`/`url`).
 *   - instructions:  `~/.gemini/GEMINI.md` (the global context file)
 *   - model pref:    `~/.gemini/settings.json` `model` — accepts either a bare string or a nested
 *                    `{ name: "…" }` object (Gemini has used both across versions).
 *   - credentials:   `~/.gemini/oauth_creds.json` — EXISTENCE only (Google OAuth), or a `GEMINI_API_KEY`
 *                    / `GOOGLE_API_KEY` present in the environment (NAME detected, value never read).
 */
import path from "node:path";
import type { ScanFs } from "./scan-fs.js";
import { nodeScanFs } from "./scan-fs.js";
import { normalizeMcpServerMap, type McpReferenceContext } from "./mcp-normalize.js";
import { readInstructionFile, readJsonFile } from "./read-helpers.js";
import type {
  AgentImportables,
  CredentialPresence,
  ImportedInstruction,
  ImportedMcpServer,
  ImportedModelPref
} from "./types.js";

export interface GeminiReadOptions {
  /** The home directory to resolve `~/.gemini` under. */
  readonly home: string;
  readonly fs?: ScanFs;
  /** Ambient environment — checked (names only) for `GEMINI_API_KEY` / `GOOGLE_API_KEY` presence. */
  readonly env?: Record<string, string | undefined>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read `mcpServers` from `~/.gemini/settings.json`. */
export function readGeminiMcpServers(fs: ScanFs, home: string, context?: McpReferenceContext, warnings: string[] = []): ImportedMcpServer[] {
  const settings = asRecord(readJsonFile(fs, path.join(home, ".gemini", "settings.json"), warnings));
  return settings === undefined ? [] : normalizeMcpServerMap(settings.mcpServers, context);
}

/** Read `~/.gemini/GEMINI.md` as a normalized instruction block. */
export function readGeminiInstructions(fs: ScanFs, home: string): ImportedInstruction[] {
  const instruction = readInstructionFile(fs, path.join(home, ".gemini", "GEMINI.md"), ".gemini/GEMINI.md");
  return instruction !== undefined ? [instruction] : [];
}

/** Read the active `model` from `~/.gemini/settings.json` (bare string or `{ name }`). */
export function readGeminiModelPref(fs: ScanFs, home: string): ImportedModelPref | undefined {
  const settings = asRecord(readJsonFile(fs, path.join(home, ".gemini", "settings.json")));
  if (settings === undefined) {
    return undefined;
  }
  let model = "";
  if (typeof settings.model === "string") {
    model = settings.model.trim();
  } else {
    const nested = asRecord(settings.model);
    if (nested !== undefined && typeof nested.name === "string") {
      model = nested.name.trim();
    }
  }
  if (model.length === 0) {
    return undefined;
  }
  return { model, provider: "google", sourcePath: ".gemini/settings.json" };
}

/** Detect a Google credential (shown by `/import agents`, never imported): its OAuth store, or a key name in the env. */
function detectGeminiCredentials(fs: ScanFs, home: string, env: Record<string, string | undefined>): CredentialPresence {
  if (fs.isNonEmptyFile(path.join(home, ".gemini", "oauth_creds.json"))) {
    return "present";
  }
  const key = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim();
  return key !== undefined && key.length > 0 ? "present" : "none";
}

/** Full Gemini CLI importables bundle. */
export function readGeminiImportables(options: GeminiReadOptions): AgentImportables {
  const fs = options.fs ?? nodeScanFs();
  const home = options.home;
  const env = options.env ?? {};
  const configDir = path.join(home, ".gemini");
  const installed = fs.isDirectory(configDir);
  const warnings: string[] = [];
  const mcpServers = readGeminiMcpServers(fs, home, options.env === undefined ? undefined : { env, home, shortReferences: true }, warnings);
  const instructions = readGeminiInstructions(fs, home);
  const modelPref = readGeminiModelPref(fs, home);
  const credentials = detectGeminiCredentials(fs, home, env);
  return {
    id: "gemini-cli",
    displayName: "Gemini CLI",
    installed,
    configDir,
    credentials,
    mcpServers,
    instructions,
    ...(modelPref !== undefined ? { modelPref } : {}),
    subagents: 0,
    warnings
  };
}
