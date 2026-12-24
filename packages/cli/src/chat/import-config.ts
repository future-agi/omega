import { regExpReplace, regExpTest } from "../own-fields.js";
/**
 * Phase IMPORT — read another agent CLI's config so Omega can reuse it. Slice 1 is a READ-ONLY detector + preview:
 * it reports what's importable (configured providers, the MCP catalog) WITHOUT ever printing a secret value. The
 * actual apply (copy provider keys into Omega's governed store; install MCP servers) is a follow-up that reuses the
 * MCP.3b 0600 secret path.
 *
 * Config locations (verified on-machine 2026-06-25):
 *  - Hermes:   ~/.hermes/auth.json (JSON: providers/active_provider/credential_pool) · ~/.hermes/.env (secrets) ·
 *              ~/.hermes/config.yaml (YAML) · ~/.hermes/hermes-agent/optional-mcps/<id>/manifest.yaml (MCP catalog)
 *  - OpenClaw: ~/.openclaw/openclaw.json (JSON, nested) · ~/.openclaw/.env (shared secrets) ·
 *              ~/.openclaw/extensions/<id> (plugins)
 *
 * SECURITY: this module reads files that contain secrets but returns only NAMES (provider ids, env-var keys, MCP
 * ids) — never a secret value. The preview is safe to render in chat scrollback.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type ImportToolId = "hermes" | "openclaw";

export interface ImportSource {
  readonly tool: ImportToolId;
  readonly found: boolean;
  /** The tool's config home (e.g. ~/.hermes). */
  readonly home: string;
  /** Configured provider ids (e.g. anthropic, copilot) — names only. */
  readonly providers: readonly string[];
  /** The active/default provider, if the tool records one. */
  readonly activeProvider?: string;
  /** Credential env-var NAMES present in the tool's .env (never values), filtered to likely credentials. */
  readonly credentialEnvKeys: readonly string[];
  /** MCP servers / catalog entries the tool exposes (ids only). */
  readonly mcpCatalog: readonly string[];
}

function homeFor(tool: ImportToolId, env: NodeJS.ProcessEnv): string {
  const root = env.HOME ?? env.USERPROFILE ?? homedir();
  return path.join(root, tool === "hermes" ? ".hermes" : ".openclaw");
}

/** Parse a dotenv file → the KEY names only (values never returned). Resilient to comments/blank lines. */
export function readEnvKeyNames(file: string): readonly string[] {
  if (!existsSync(file)) return [];
  let raw: string;
  try { raw = readTextFileSync(file); } catch { return []; }
  const keys: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = regExpReplace(trimmed.slice(0, eq), /^export\s+/, "").trim();
    if (regExpTest(/^[A-Za-z_][A-Za-z0-9_]*$/, key)) keys.push(key);
  }
  return keys;
}

/** Known provider env-var → Omega vendor (mirrors API_KEY_OVERLAY_VENDORS), for the governed key import. */
export const PROVIDER_ENV_TO_VENDOR: Readonly<Record<string, string>> = {
  ANTHROPIC_API_KEY: "anthropic",
  OPENAI_API_KEY: "openai",
  GEMINI_API_KEY: "google",
  GOOGLE_API_KEY: "google",
  OPENROUTER_API_KEY: "openrouter",
  GROQ_API_KEY: "groq",
  XAI_API_KEY: "xai",
  DEEPSEEK_API_KEY: "deepseek",
  MISTRAL_API_KEY: "mistral"
};

/** Full dotenv parse → {KEY: value}. Used ONLY at apply time (the value is then stored via the governed path). */
export function readEnv(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  let raw: string;
  try { raw = readTextFileSync(file); } catch { return {}; }
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).replace(/^export\s+/, "").trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** Map a parsed env to (vendor, value) provider credentials to import. Skips empty values; dedups by vendor. */
export function mapProviderCredentials(env: Readonly<Record<string, string>>): readonly { readonly vendor: string; readonly value: string }[] {
  const seen = new Set<string>();
  const out: { vendor: string; value: string }[] = [];
  for (const [key, vendor] of Object.entries(PROVIDER_ENV_TO_VENDOR)) {
    const value = env[key];
    if (value !== undefined && value.length > 0 && !seen.has(vendor)) {
      seen.add(vendor);
      out.push({ vendor, value });
    }
  }
  return out;
}

/** The source `.env` path for a tool's home (where its provider keys live). */
export function importEnvPath(home: string): string {
  return path.join(home, ".env");
}

/** Keep only env keys that look like credentials (so the preview doesn't list non-secret config vars). */
export function credentialLikeKeys(keys: readonly string[]): readonly string[] {
  return keys.filter((k) => regExpTest(/(_API_KEY|_TOKEN|_SECRET|_KEY|APIKEY|PASSWORD|CREDENTIAL)$/i, k));
}

function readJson(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readTextFileSync(file)) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function listDirNames(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
}

function detectHermes(home: string): ImportSource {
  const auth = readJson(path.join(home, "auth.json"));
  const pool = Array.isArray(auth?.credential_pool) ? (auth!.credential_pool as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const providersList = Array.isArray(auth?.providers) ? (auth!.providers as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const providers = [...new Set([...pool, ...providersList])].sort();
  const active = typeof auth?.active_provider === "string" ? auth.active_provider : undefined;
  const credentialEnvKeys = credentialLikeKeys(readEnvKeyNames(path.join(home, ".env")));
  const mcpCatalog = listDirNames(path.join(home, "hermes-agent", "optional-mcps"));
  return {
    tool: "hermes",
    found: existsSync(home),
    home,
    providers,
    ...(active !== undefined ? { activeProvider: active } : {}),
    credentialEnvKeys,
    mcpCatalog
  };
}

function detectOpenClaw(home: string): ImportSource {
  const cfg = readJson(path.join(home, "openclaw.json"));
  // OpenClaw nests provider/agent config; surface any top-level "providers" map keys if present.
  const providersObj = cfg?.providers;
  const providers = providersObj !== null && typeof providersObj === "object" && !Array.isArray(providersObj)
    ? Object.keys(providersObj as Record<string, unknown>).sort()
    : [];
  const credentialEnvKeys = credentialLikeKeys(readEnvKeyNames(path.join(home, ".env")));
  const mcpCatalog = listDirNames(path.join(home, "extensions"));
  return {
    tool: "openclaw",
    found: existsSync(home),
    home,
    providers,
    credentialEnvKeys,
    mcpCatalog
  };
}

/** Detect importable config from the known agent CLIs. Read-only; never returns secret values. */
export function detectImportSources(env: NodeJS.ProcessEnv = process.env): readonly ImportSource[] {
  return [detectHermes(homeFor("hermes", env)), detectOpenClaw(homeFor("openclaw", env))];
}

/** A human preview line per source (names only — safe for chat scrollback). */
export function describeImportSource(s: ImportSource): string {
  if (!s.found) return `${s.tool}: not found (${s.home})`;
  const parts = [
    `providers: ${s.providers.length > 0 ? s.providers.join(", ") : "none"}`,
    ...(s.activeProvider !== undefined ? [`active: ${s.activeProvider}`] : []),
    `credential env vars: ${s.credentialEnvKeys.length}`,
    `MCP catalog: ${s.mcpCatalog.length > 0 ? s.mcpCatalog.join(", ") : "none"}`
  ];
  return `${s.tool} (${s.home}) — ${parts.join(" · ")}`;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readTextFileSync } from "../json-file.js";
