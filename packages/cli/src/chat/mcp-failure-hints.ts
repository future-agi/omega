/**
 * W1-16 — MCP failures teach the fix. Classifies a bridge (connect/import) failure into the
 * existing auth-state taxonomy (`mcp-auth-state.ts`: needs-key / needs-oauth / local-setup)
 * extended with three error-shape kinds (spawn-missing / timeout / not-mcp) and core's refusal of a
 * tool that would take a name Omega reserves for its own tools (reserved-name), and renders ONE note
 * where the fix IS the headline; the raw error is demoted to an indented `details:` tail (the same
 * demotion convention as `auth-error-hint.ts`), still capped.
 *
 * Pure: env and stored-secret NAMES are inputs; this module never reads or prints a secret VALUE.
 * The details tail keeps the legacy `MCP server '<name>' unavailable:` marker so note-parsing
 * fallbacks (status-formatters `buildMcpInventory`) still recognize a failed server.
 * Every advertised action is real ON THE SURFACE THAT PRINTS IT (REVIEW-20/33): the interactive
 * TUI gets `/mcp key <ENV_VAR>` (masked local secret store) and `/mcp reconnect <name>` (live
 * re-bridge, no restart); classic/line-mode chat has neither command, so its hints name the shell
 * (`export <ENV_VAR>=…`) and a chat restart — the only paths that actually work there.
 */
import { isAuthError } from "./auth-error-hint.js";
import { connectorByConfiguredName } from "./connectors.js";
import { mcpServerAuthState, mcpSignInCommand, type McpAuthStateCatalogHint } from "./mcp-auth-state.js";

export type McpFailureKind =
  | "needs-key"
  | "needs-oauth"
  | "local-setup"
  | "spawn-missing"
  | "timeout"
  | "not-mcp"
  | "reserved-name"
  | "credential-store"
  | "unavailable";

/**
 * REVIEW-20/33 — which chat surface will print the hint. `/mcp key` and `/mcp reconnect` exist
 * only in the interactive TUI; classic/line-mode chat must be pointed at its real fixes instead
 * (shell `export`, restart chat).
 */
export type McpFailureHintSurface = "interactive" | "line";

/** The slice of a configured server the classifier needs (names only — never secret values). */
export interface McpFailureServerInfo {
  readonly name: string;
  readonly command?: string;
  readonly url?: string;
  /** Env var NAMES the config leaves as empty placeholders (the user must supply these). */
  readonly placeholderEnvKeys: readonly string[];
  readonly authTokenEnv?: string;
  /** Header names the entry sends itself (a key in a header, for example). */
  readonly headerNames?: readonly string[];
}

/** Catalog metadata when the server matches a curated connector (adds the install/setup note). */
export interface McpFailureCatalogHint extends McpAuthStateCatalogHint {
  readonly setupNote?: string;
}

export interface McpFailureHint {
  readonly kind: McpFailureKind;
  /** One line: what is wrong + the fix action (true commands only). */
  readonly headline: string;
  /** The raw error, demoted + capped, keeping the legacy `unavailable` marker for note parsers. */
  readonly details: string;
  /** `headline\ndetails` — the bridge note as printed. */
  readonly note: string;
}

/** Raw-detail cap, matching the bridge's historical 120-char cap. */
const DETAIL_CAP = 120;

/** The variable a configured env value stands for: its own name when it is empty, `NAME` for `${NAME}`; otherwise none. */
export function mcpPlaceholderSource(key: string, value: string): string | undefined {
  return value === "" ? key : /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)?.[1];
}

/** Names of the variables the person supplies: those a placeholder in the configured env stands for. */
export function mcpPlaceholderEnvKeys(configEnv: Readonly<Record<string, string>> | undefined): readonly string[] {
  return Object.entries(configEnv ?? {}).flatMap(([key, value]) => mcpPlaceholderSource(key, value) ?? []);
}

/** Catalog hint (auth kind + required env + setup note) for a configured server name, when curated. */
export function mcpFailureCatalogHintFor(name: string): McpFailureCatalogHint | undefined {
  const entry = connectorByConfiguredName(name);
  if (entry === undefined) {
    return undefined;
  }
  return {
    auth: entry.auth,
    ...(entry.requiresEnv !== undefined ? { requiresEnv: entry.requiresEnv } : {}),
    ...(entry.setupNote !== undefined ? { setupNote: entry.setupNote } : {})
  };
}

/** stdio spawn failed because the executable does not exist (ENOENT and friends). */
function isSpawnMissingShape(m: string): boolean {
  return m.includes("enoent") || m.includes("command not found") || m.includes("no such file");
}

/** The server never answered in time. */
function isTimeoutShape(m: string): boolean {
  return m.includes("etimedout") || m.includes("esockettimedout") || m.includes("timed out") || m.includes("timeout");
}

/** An http endpoint answered, but not with MCP (HTML page, 404/405, non-JSON-RPC body). */
function isNotMcpShape(m: string): boolean {
  return (
    m.includes("no json-rpc response") ||
    m.includes("unexpected token") ||
    m.includes("invalid json") ||
    m.includes("<!doctype") ||
    m.includes("<html") ||
    m.includes("text/html") || m.includes("unsupported content type") ||
    m.includes("404") ||
    m.includes("405")
  );
}

/**
 * Core's `importMcpTools` refused the server because one of its tools, under the server's prefix, would take a name
 * Omega reserves for its own tools. The tool's own name and the name it would get, from that message.
 */
function reservedToolNameShape(rawError: string): { readonly mcpName: string; readonly omegaName: string } | undefined {
  const match = /lists a tool "(.+?)" that would be named "([^"]+)", a name Omega reserves for its own tools, which an MCP tool may not take/.exec(rawError);
  return match === null ? undefined : { mcpName: match[1]!, omegaName: match[2]! };
}

/** The server answered with an auth rejection even though the credential names look satisfied. */
function isAuthRejectionShape(m: string): boolean {
  return isAuthError(m) || m.includes("403") || m.includes("forbidden") || m.includes("invalid token");
}

// The terminal command that signs in to a remote MCP server stands in mcp-auth-state.ts, a small module.
// `omega doctor` needs it on every run, and this file here brings the connectors and the commands
// behind them.
export { mcpSignInCommand };

/**
 * A remote server asked for a sign-in: it answered 401 to an entry that sends no key of its own, or the entry's own
 * sign-in is missing or over (the client then says only "Unauthorized"). A 403 is a refusal a new sign-in does not fix.
 */
function isSignInShape(m: string, headerNames: readonly string[]): boolean {
  return m === "unauthorized" || (headerNames.length === 0 && /\bstatus 401\b/.test(m));
}

/**
 * Classify one bridge failure and build the note. Priority: a tool name Omega reserves first (the server answered;
 * only a new server name fixes it), then a missing executable (spawn-missing), then known config blockers from the auth-state taxonomy (needs-key /
 * needs-oauth / local-setup — fixable without reading the error), then error shapes (credential
 * rejected, timeout, not-mcp), then a plain fallback. `surface` picks fix commands that actually
 * exist where the hint prints (REVIEW-20/33): line mode never gets `/mcp key` or `/mcp reconnect`.
 * `shownError` (default `rawError`) is the text the `details:` tail shows; only `rawError` is classified.
 */
export function classifyMcpFailure(
  server: McpFailureServerInfo,
  rawError: string,
  env: Readonly<Record<string, string | undefined>>,
  catalog?: McpFailureCatalogHint,
  storedSecrets?: ReadonlySet<string>,
  surface: McpFailureHintSurface = "interactive",
  shownError: string = rawError
): McpFailureHint {
  const m = rawError.toLowerCase();
  const transport = server.url !== undefined && server.url.length > 0 ? "http" : "stdio";
  const line = surface === "line";
  // The real "try again" action per surface: the TUI re-bridges live; line mode re-bridges at start.
  const thenRetry = line ? "then restart chat to re-bridge" : `then /mcp reconnect ${server.name}`;
  const retries = line ? "restart chat to retry" : `/mcp reconnect ${server.name} retries without a restart`;

  if (m.startsWith("mcp credential store is unreadable at ") || m.startsWith("mcp credential store is unreadable: ")) {
    return buildHint(
      "credential-store",
      `  ⚠ MCP "${server.name}" cannot read its credential store — ${rawError} · ${thenRetry}`,
      server.name,
      shownError
    );
  }

  // A URL entry that names no key says how it signs in by itself: a catalog recipe of the same name (its key) does not apply.
  const recipe = transport === "http" && server.authTokenEnv === undefined ? undefined : catalog;

  const reserved = reservedToolNameShape(rawError);
  if (reserved !== undefined) {
    // Chat imports a server's tools as `<server>_<tool>`, so a new server name is the fix; a reconnect would refuse again.
    return buildHint(
      "reserved-name",
      `  ⚠ MCP "${server.name}" not bridged — its tool "${reserved.mcpName}" would be named "${reserved.omegaName}", a name Omega reserves for its own tools · rename the server in your MCP config, then restart chat`,
      server.name,
      shownError
    );
  }

  if (transport === "stdio" && isSpawnMissingShape(m)) {
    const command = server.command ?? "";
    const fix = catalog?.setupNote !== undefined
      ? `setup: ${catalog.setupNote} · ${thenRetry}`
      : line ? `install it, ${thenRetry}` : `install it, then /mcp reconnect ${server.name} (no restart needed)`;
    return buildHint("spawn-missing", `  ⚠ MCP "${server.name}" — command "${command}" not found on PATH · ${fix}`, server.name, shownError);
  }

  const auth = mcpServerAuthState(
    {
      name: server.name,
      envKeys: server.placeholderEnvKeys,
      ...(server.authTokenEnv !== undefined ? { authTokenEnv: server.authTokenEnv } : {})
    },
    env,
    recipe,
    storedSecrets
  );
  if (auth.state === "needs-key" && auth.missingEnv.length > 0) {
    const first = auth.missingEnv[0] ?? "";
    // REVIEW-33 — `/mcp key` is interactive-UI-only; the line surface gets the shell path instead.
    const fastest = line
      ? `fastest: export ${variableToCopy(first)}=… in the shell that runs omega chat, then restart chat`
      : `fastest: /mcp key ${first} (input masked; saved locally for MCP authentication)`;
    return buildHint(
      "needs-key",
      `  ⚠ MCP "${server.name}" needs its key — set ${auth.missingEnv.join(", ")} · ${fastest}`,
      server.name,
      shownError
    );
  }
  if (auth.state === "needs-oauth") {
    return buildHint(
      "needs-oauth",
      `  ⚠ MCP "${server.name}" needs its OAuth login — run the server's login flow to authorize, ${thenRetry}`,
      server.name,
      shownError
    );
  }
  if (auth.state === "local-setup") {
    const fix = catalog?.setupNote !== undefined
      ? `${catalog.setupNote} · ${thenRetry}`
      : `finish its README setup, ${thenRetry}`;
    return buildHint("local-setup", `  ⚠ MCP "${server.name}" needs local setup — ${fix}`, server.name, shownError);
  }

  if (transport === "http" && server.authTokenEnv === undefined && isSignInShape(m, server.headerNames ?? [])) {
    return buildHint(
      "needs-oauth",
      `  ⚠ MCP "${server.name}" needs you to sign in — run: ${mcpSignInCommand(server.name)}, ${line ? "then start the chat again" : `then /mcp reconnect ${server.name}`}` +
        ` · it takes an API key instead? omega mcp add ${wordToCopy(server.name, "NAME")} --url <URL> --auth-token-env <VARIABLE>`,
      server.name,
      shownError
    );
  }
  if (isAuthRejectionShape(m)) {
    const keyName = auth.requiresEnv[0];
    const fix = keyName !== undefined
      ? (line
        ? `${keyName} may be wrong or expired · update it: export ${variableToCopy(keyName)}=… in your shell, then restart chat`
        : `${keyName} may be wrong or expired · update it: /mcp key ${keyName} (input masked; saved locally for MCP authentication)`)
      : `update the key it uses, ${thenRetry}`;
    return buildHint("needs-key", `  ⚠ MCP "${server.name}" rejected its credential — ${fix}`, server.name, shownError);
  }
  if (isTimeoutShape(m)) {
    return buildHint(
      "timeout",
      `  ⚠ MCP "${server.name}" timed out before answering — ${transport === "stdio" && m.includes("startup timed out") ? `a first start can still be downloading: omega mcp test ${wordToCopy(server.name, "NAME")} waits longer` : "check it is up and reachable"} · ${retries}`,
      server.name,
      shownError
    );
  }
  if (transport === "http" && isNotMcpShape(m)) {
    return buildHint(
      "not-mcp",
      `  ⚠ MCP "${server.name}" — ${addressOrigin(server.url)} answered, but not with MCP (wrong endpoint path?) · check its address (omega mcp get ${wordToCopy(server.name, "NAME")}) and fix it, ${thenRetry}`,
      server.name,
      shownError
    );
  }
  return buildHint(
    "unavailable",
    `  ⚠ MCP "${server.name}" ${(transport === "http" ? remoteFailureReason(m, server.name) : undefined) ?? "failed to connect"} · ${retries}`,
    server.name,
    shownError
  );
}

function buildHint(kind: McpFailureKind, headline: string, name: string, rawError: string): McpFailureHint {
  const details = `    details: MCP server '${name}' unavailable: ${rawError.slice(0, DETAIL_CAP)}`;
  return { kind, headline, details, note: `${headline}\n${details}` };
}

/** Why a remote server could not be used, in words, for the answers that no key, sign-in or other path fixes. */
function remoteFailureReason(m: string, name: string): string | undefined {
  const status = /\bstatus (\d{3})\b/.exec(m)?.[1];
  if (status === "410") return "is no longer at this address (410) — look up its current one, then: omega mcp remove " + wordToCopy(name, "NAME") + " and omega mcp add " + wordToCopy(name, "NAME") + " --url <URL>";
  if (status === "429") return "gets too many requests right now (429) — wait a minute";
  if (status?.startsWith("5") === true) return `has a problem of its own right now (${status}) — wait a little`;
  if (status === undefined && m.startsWith("mcp http request failed") || m.includes("redirects are disabled")) return `could not be reached — check its address (omega mcp get ${wordToCopy(name, "NAME")}) and your network`;
  return undefined;
}

/** The host part of an address: its path, query or user part may hold the server's key. */
function addressOrigin(url: string | undefined): string {
  return url !== undefined && URL.canParse(url) ? new URL(url).origin : "its address";
}
import { variableToCopy, wordToCopy } from "../copy-line.js";
