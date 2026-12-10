/**
 * Phase MCP slice 2 — per-server AUTH STATE (read-only display for `/mcp list`).
 *
 * Pure, so it is testable without the surface. Reports whether a configured MCP server looks ready to use:
 * `ready` (no creds needed / all present), `needs-key` (a referenced env var is unset), `needs-oauth` (a
 * catalog server whose auth is an OAuth handshake), or `local-setup` (a catalog server needing a local clone).
 *
 * SECURITY: this only ever handles env var NAMES and presence — it NEVER reads or returns a secret VALUE. The
 * `/mcp list` "no secrets" safety contract holds. Credential setup is always pointed at the governed key path
 * (`omega login` / the shell), never "paste it in chat".
 */

export type McpAuthState = "ready" | "needs-key" | "needs-oauth" | "local-setup";

/** The slice of a configured server this helper needs (matches ChatMcpServerInventory.config + name). */
export interface McpAuthStateServer {
  readonly name: string;
  readonly envKeys: readonly string[];
  readonly authTokenEnv?: string;
}

/** Optional authoritative metadata when the server matches a curated connector-catalog entry. */
export interface McpAuthStateCatalogHint {
  readonly auth: "none" | "api_key" | "oauth" | "local-setup";
  readonly requiresEnv?: readonly string[];
}

export interface McpAuthStateResult {
  readonly state: McpAuthState;
  /** Env var NAMES the server needs (never values). */
  readonly requiresEnv: readonly string[];
  /** Of `requiresEnv`, the names NOT currently set in the environment. */
  readonly missingEnv: readonly string[];
  /** One honest follow-up line; always routes secret entry to the governed path, never chat. */
  readonly hint?: string;
}

function isSet(env: Readonly<Record<string, string | undefined>>, name: string): boolean {
  const value = env[name];
  return value !== undefined && value.length > 0;
}

function unique(names: readonly string[]): readonly string[] {
  return [...new Set(names.filter((n) => n.length > 0))];
}

export function mcpServerAuthState(
  server: McpAuthStateServer,
  env: Readonly<Record<string, string | undefined>>,
  catalog?: McpAuthStateCatalogHint,
  /** Env-var names the user has stored in-chat (mcp-secrets) — treated as satisfied (Phase MCP 3b). */
  storedSecrets?: ReadonlySet<string>
): McpAuthStateResult {
  // Catalog servers carry authoritative auth metadata; trust it over guessing from raw env keys.
  const requiresEnv = unique(
    catalog !== undefined
      ? [...(catalog.requiresEnv ?? []), ...(server.authTokenEnv ? [server.authTokenEnv] : [])]
      : [...server.envKeys, ...(server.authTokenEnv ? [server.authTokenEnv] : [])]
  );
  const missingEnv = requiresEnv.filter((name) => !isSet(env, name) && !(storedSecrets?.has(name) ?? false));

  if (catalog?.auth === "local-setup") {
    return { state: "local-setup", requiresEnv, missingEnv, hint: "needs a local setup/clone before it works" };
  }
  if (catalog?.auth === "oauth") {
    // OAuth completion can't be verified from env here — surface the actionable state.
    return { state: "needs-oauth", requiresEnv, missingEnv, hint: "run its OAuth login to authorize" };
  }
  if (requiresEnv.length === 0) {
    return { state: "ready", requiresEnv, missingEnv };
  }
  if (missingEnv.length > 0) {
    return {
      state: "needs-key",
      requiresEnv,
      missingEnv,
      hint: `set ${missingEnv.join(", ")} via the shell or \`omega login\` — never paste a secret in chat`
    };
  }
  return { state: "ready", requiresEnv, missingEnv };
}

/** A short tag for the text `/mcp list` rendering. */
export function mcpAuthStateTag(result: McpAuthStateResult): string {
  switch (result.state) {
    case "ready":
      return "auth ok";
    case "needs-key":
      return `needs ${result.missingEnv.join(", ")}`;
    case "needs-oauth":
      return "needs oauth";
    case "local-setup":
      return "needs setup";
  }
}
