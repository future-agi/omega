/**
 * LOCAL-AGENT IMPORT — normalize a foreign tool's `{ name: {…} }` MCP server map into the Omega
 * `ImportedMcpServer` shape (structurally `chat/config.ts` `ChatMcpServerConfig`).
 *
 * WHY a dedicated normalizer (rather than importing world-import-adapters' `parseMcpServers`): that
 * one is private to the example-CLI world-import subsystem and only exported behind a `…ForTest` seam.
 * This track covers the REAL tools (Claude Code / Codex / Gemini / Cursor), whose maps arrive from
 * both JSON (`mcpServers` object) and TOML (`[mcp_servers.*]` tables). We accept BOTH camelCase (Omega)
 * and snake_case (foreign) spellings for the bearer-token env field, and both `type`/`transport`
 * hints, then reduce to the same normalized shape so the integrator has one thing to hand to the sink.
 *
 * Values in `env`/`headers` are carried structurally (they can be secrets — inherent to the source
 * config) and are ONLY ever rendered as names by the formatters, mirroring the `WorldImportServer`
 * precedent. This module never reads the filesystem; it only reshapes an already-parsed value.
 */
import type { ImportedMcpServer } from "./types.js";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  const rec = asRecord(value);
  if (rec === undefined) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(rec)) {
    // Coerce scalar values to strings (TOML env can arrive as booleans/numbers); drop nested objects.
    if (typeof raw === "string") {
      out[key] = raw;
    } else if (typeof raw === "number" || typeof raw === "boolean") {
      out[key] = String(raw);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Normalize one server config object (already keyed by `name`). Returns undefined when unusable. */
export function normalizeMcpServer(name: string, raw: unknown): ImportedMcpServer | undefined {
  const cfg = asRecord(raw);
  if (cfg === undefined || name.length === 0) {
    return undefined;
  }
  const command = typeof cfg.command === "string" && cfg.command.length > 0 ? cfg.command : undefined;
  // Accept `url` or the SSE/HTTP `serverUrl`/`server_url` spellings some tools use.
  const url =
    typeof cfg.url === "string" && cfg.url.length > 0
      ? cfg.url
      : typeof cfg.serverUrl === "string" && cfg.serverUrl.length > 0
        ? cfg.serverUrl
        : typeof cfg.server_url === "string" && (cfg.server_url as string).length > 0
          ? (cfg.server_url as string)
          : undefined;
  if (command === undefined && url === undefined) {
    // Neither a launchable command nor a remote URL — nothing the sink could connect to.
    return undefined;
  }
  const args = Array.isArray(cfg.args)
    ? cfg.args.filter((a): a is string => typeof a === "string")
    : undefined;
  const env = stringRecord(cfg.env);
  const headers = stringRecord(cfg.headers);
  const authTokenEnv =
    typeof cfg.authTokenEnv === "string"
      ? cfg.authTokenEnv
      : typeof cfg.auth_token_env === "string"
        ? cfg.auth_token_env
        : undefined;
  const transport: "stdio" | "http" = command !== undefined ? "stdio" : "http";
  return {
    name,
    transport,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined && args.length > 0 ? { args } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(authTokenEnv !== undefined ? { authTokenEnv } : {}),
    ...(headers !== undefined ? { headers } : {})
  };
}

/**
 * Normalize a `{ name: {…} }` map (the value of an `mcpServers` field or a `[mcp_servers]` TOML table)
 * into a sorted `ImportedMcpServer[]`. Non-object entries and unusable configs are skipped.
 */
export function normalizeMcpServerMap(map: unknown): ImportedMcpServer[] {
  const record = asRecord(map);
  if (record === undefined) {
    return [];
  }
  const out: ImportedMcpServer[] = [];
  for (const [name, raw] of Object.entries(record)) {
    const server = normalizeMcpServer(name, raw);
    if (server !== undefined) {
      out.push(server);
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Normalize a document that wraps the map under an `mcpServers` key (Claude Code / Cursor / Gemini). */
export function normalizeMcpServersDoc(doc: unknown): ImportedMcpServer[] {
  const record = asRecord(doc);
  return record === undefined ? [] : normalizeMcpServerMap(record.mcpServers);
}
