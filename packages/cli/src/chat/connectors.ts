/**
 * Connector catalog — Omega's REAL connector surface is MCP servers. This module turns "connect
 * Linear / GitHub / Notion / LINE …" into a curated list of genuine MCP-server recipes that
 * onboarding (and `/connect`) can add with one keystroke. Adding a connector writes through the SAME
 * config the `omega mcp` command uses (`addMcpServer`), so the server is bridged into the governed
 * tool set on the next chat — no parallel registry, no stub.
 *
 * Each entry is a real, well-known MCP server. `auth` is honest about what the connector needs before
 * it works: `none` (runs as-is), `api_key`/`oauth` (set the named env var / register an OAuth client and
 * run its login), or `local-setup` (needs a local clone or credentials first). Onboarding shows this so
 * a user isn't surprised.
 */
import type { McpServerEntry, Scope, McpCommandIo } from "../mcp-command.js";
import { addMcpServer, configuredServerNames } from "../mcp-command.js";
import { CONNECTOR_CATALOG, WITHDRAWN_CONNECTORS } from "./connector-recipes.generated.js";
import { isValidMcpAuthHeader, isValidMcpAuthPrefix, type ChatMcpServerConfig } from "./config.js";
import { mcpServerAuthState } from "./mcp-auth-state.js";
import { mcpSecretNames } from "./mcp-secrets.js";
import { loadMcpTokens } from "./mcp-token-store.js";

export type ConnectorAuth = "none" | "api_key" | "oauth" | "local-setup";

/** Who publishes a recipe's server: the service's vendor, the MCP project (a maintained reference server), or Future AGI. */
export type ConnectorPublisher = "vendor" | "reference" | "futureagi";

/**
 * A recipe the catalog removed, kept so `addConnector` can say why: by the community-package policy
 * (vendor, reference or Future AGI servers only), or because the CLI has no way to sign in to the vendor's server.
 */
export interface WithdrawnConnector {
  readonly id: string;
  readonly label: string;
  /**
   * `community`: the server was a community package. `archived`: a reference server upstream archived.
   * `sign-in`: the catalog does not list the server: the shared catalog leaves it out of the OSS registry,
   * the local deny list names it, or no record of its URL gives the CLI a known way in (a documented OAuth sign-in
   * `omega mcp login` can complete, or one bearer key); see `detail`. */
  readonly reason: "community" | "archived" | "sign-in";
  /** For `sign-in`: why, as the generator states it (the shared catalog's rule, the local deny list, or the server's records). */
  readonly detail?: string;
}

/** Non-secret routing settings, stored as config headers, never in the credential store. */
export interface ConnectorHeaderSetting {
  readonly name: string;
  readonly label: string;
  readonly help?: string;
  readonly prefix?: string;
}

export interface ConnectorCatalogEntry {
  readonly settingsHeaders?: readonly ConnectorHeaderSetting[];
  readonly id: string;
  readonly label: string;
  readonly category: "messaging" | "productivity" | "dev" | "search" | "files";
  readonly summary: string;
  /** What the user must provide before it works. */
  readonly auth: ConnectorAuth;
  /** Env var(s) the server reads for credentials (shown as the "needs" hint). */
  readonly requiresEnv?: readonly string[];
  /**
   * What to do before it works, beyond setting `requiresEnv`: the credential setup for `local-setup`,
   * a placeholder to replace, the exact sign-in commands of an `oauth` recipe, or what the key must be.
   */
  readonly setupNote?: string;
  /** The MCP server config written verbatim (sans `name`, which is the connector id). */
  readonly server: Omit<McpServerEntry, "name"> & Pick<ChatMcpServerConfig, "authHeader" | "authPrefix" | "authQueryParam" | "nonSecretHeaders">;
  /** Who publishes the server (never a community package). */
  readonly publisher: ConnectorPublisher;
}

/**
 * The curated catalog, generated into `connector-recipes.generated.ts` by
 * `scripts/connectors/oss-registry/generate.mjs` from the same source as the SDK's
 * `MCP_SERVER_CATALOG`: the shared connector catalog's public subset plus that generator's overlay.
 * A recipe for a catalog server reuses the catalog's command or URL, so the two lists cannot drift.
 * Every recipe's server is published by its vendor, by the MCP project (a maintained reference
 * server) or by Future AGI: the community-package policy keeps community packages and archived
 * reference servers out, and `WITHDRAWN_CONNECTORS` lists the recipes it removed.
 */
export { CONNECTOR_CATALOG, WITHDRAWN_CONNECTORS };

/** Names a configured server commonly has for a recipe's server (an import from another client, say). */
const CONNECTOR_NAME_ALIASES: Readonly<Record<string, readonly string[]>> = {
  dingtalk: ["ding-talk", "dingtalk-mcp", "dingding"],
  fetch: ["web-fetch", "fetch-mcp", "mcp-fetch", "server-fetch"],
  filesystem: ["fs", "file-system", "filesystem-mcp", "server-filesystem", "modelcontextprotocol-server-filesystem"],
  github: ["github-mcp", "github-server", "server-github", "modelcontextprotocol-server-github"],
  line: ["line-bot", "line-mcp", "line-bot-mcp-server"],
  sms: ["twilio", "twilio-mcp", "twilio-mcp-server"],
  notion: ["notion-mcp", "notion-server", "notionhq-notion-mcp-server"],
  playwright: ["browser", "browser-playwright", "playwright-browser", "playwright-mcp", "mcp-playwright"]
};

/** Look up a catalog entry by id. */
export function connectorById(id: string): ConnectorCatalogEntry | undefined {
  return CONNECTOR_CATALOG.find((c) => c.id === id);
}

/** Resolve a configured MCP server name back to the curated connector catalog id when possible. */
export function connectorIdForConfiguredName(name: string): string | undefined {
  const normalized = normalizeConnectorName(name);
  if (normalized.length === 0) {
    return undefined;
  }
  for (const connector of CONNECTOR_CATALOG) {
    const candidates = [
      connector.id,
      connector.label,
      ...(CONNECTOR_NAME_ALIASES[connector.id] ?? []),
    ].map(normalizeConnectorName);
    if (candidates.includes(normalized)) {
      return connector.id;
    }
  }
  return undefined;
}

/** Look up a catalog entry by the configured MCP server name, including common imported aliases. */
export function connectorByConfiguredName(name: string): ConnectorCatalogEntry | undefined {
  const id = connectorIdForConfiguredName(name);
  return id !== undefined ? connectorById(id) : undefined;
}

/** Resolve an imported MCP tool name back to the catalog connector when it uses Omega's server-prefix bridge. */
export function connectorIdForToolName(name: string): string | undefined {
  const normalized = name.trim();
  if (normalized.length === 0 || !normalized.includes("_")) {
    return undefined;
  }
  const pieces = normalized.split("_").filter((piece) => piece.length > 0);
  for (let count = pieces.length - 1; count > 0; count -= 1) {
    const prefix = pieces.slice(0, count).join("_");
    const id = count > 1 || prefix.includes("-")
      ? connectorIdForConfiguredName(prefix)
      : connectorIdForExactCatalogId(prefix);
    if (id !== undefined) {
      return id;
    }
  }
  return undefined;
}

function connectorIdForExactCatalogId(name: string): string | undefined {
  const normalized = normalizeConnectorName(name);
  return CONNECTOR_CATALOG.find((connector) => normalizeConnectorName(connector.id) === normalized)?.id;
}

function normalizeConnectorName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/^@/u, "")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .replace(/-{2,}/gu, "-");
}

/** Build the `McpServerEntry` that `addConnector` writes (the connector id becomes the server name). */
export function connectorServerEntry(entry: ConnectorCatalogEntry, settings: Readonly<Record<string, string>> = {}): McpServerEntry & Pick<ChatMcpServerConfig, "authHeader" | "authPrefix" | "authQueryParam" | "nonSecretHeaders"> {
  const fields = entry.settingsHeaders ?? [];
  if (fields.length === 0) return { name: entry.id, ...entry.server };
  if (!(Object.hasOwn(entry.server, "url") && entry.server.url) || fields.length + Object.keys(entry.server.headers ?? {}).length > 2) throw new TypeError("Invalid connector settings.");
  const headers: Record<string, string> = Object.assign(Object.create(null), entry.server.headers);
  const names = new Set(["authorization", entry.server.authHeader?.toLowerCase(), ...Object.keys(headers).map((name) => name.toLowerCase())]);
  for (const field of fields) {
    const value = settings[field.name];
    if (!isValidMcpAuthHeader(field.name) || names.has(field.name.toLowerCase()) || !isValidMcpAuthPrefix(field.prefix ?? "")
      || typeof value !== "string" || value.trim().length === 0 || value.length > 4096 || /[^\x20-\x7e]/u.test(value)) {
      throw new TypeError("Required connector settings are missing or invalid.");
    }
    names.add(field.name.toLowerCase());
    headers[field.name] = (field.prefix ?? "") + value;
  }
  return { name: entry.id, ...entry.server, headers, nonSecretHeaders: [...(entry.server.nonSecretHeaders ?? []), ...fields.map((field) => field.name)] };
}

/** Prompt adapter for /connect: collect all ordinary settings before making any config write. */
export async function addConnectorWithPrompt(id: string, prompt: (setting: ConnectorHeaderSetting) => Promise<string | undefined>, scope: Scope = "user", io: McpCommandIo = {}): Promise<AddConnectorResult> {
  const entry = connectorById(id);
  const settings: Record<string, string> = Object.create(null);
  for (const field of entry?.settingsHeaders ?? []) {
    const value = await prompt(field);
    if (value === undefined) return { ok: false, id, note: "Connector setup cancelled; nothing saved." };
    settings[field.name] = value;
  }
  return addConnector(id, scope, io, settings);
}

export interface ConnectorStatus extends ConnectorCatalogEntry {
  readonly connected: boolean;
}

/** The catalog annotated with which connectors are already configured (by server name). */
export function connectorCatalogWithStatus(configuredNames: Iterable<string>): readonly ConnectorStatus[] {
  const connectedIds = new Set(
    [...configuredNames]
      .map(connectorIdForConfiguredName)
      .filter((id): id is string => id !== undefined)
  );
  return CONNECTOR_CATALOG.map((c) => ({ ...c, connected: connectedIds.has(c.id) }));
}

/** Read live connector status from the scoped MCP config (reuses `omega mcp`'s reader). */
export function listConnectors(scope: Scope = "user", io: McpCommandIo = {}): readonly ConnectorStatus[] {
  let names: readonly string[] = [];
  try {
    names = configuredServerNames(scope, io);
  } catch {
    names = [];
  }
  return connectorCatalogWithStatus(names);
}

/**
 * What is known of a connector that is in the config: that it is saved, and what it still needs. Only a chat that has
 * loaded its tools knows that it is connected. The key it needs is the one that `/mcp list` names.
 */
export function savedConnectorState(entry: ConnectorCatalogEntry, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const { authTokenEnv } = entry.server;
    const auth = mcpServerAuthState(
      { name: entry.id, envKeys: [], ...(authTokenEnv !== undefined ? { authTokenEnv } : {}) },
      env,
      entry,
      new Set(mcpSecretNames(env))
    );
    if (auth.state === "needs-key") return `saved, needs ${auth.missingEnv.join(", ")}`;
    const signedIn = (): boolean =>
      [...loadMcpTokens(env)].some(([name, token]) => Object.hasOwn(token, "binding") && connectorIdForConfiguredName(name) === entry.id);
    if (auth.state === "needs-oauth" && !signedIn()) {
      return "saved, needs a sign-in with omega mcp login";
    }
    if (auth.state === "local-setup") return "saved, needs its own setup before the first use";
  } catch {
    // A credential store that cannot be read: what is missing is not known.
  }
  return "saved";
}

export interface AddConnectorResult {
  readonly ok: boolean;
  readonly id: string;
  /** Honest follow-up the UI surfaces (set the env var, run setup, etc.). */
  readonly note?: string;
}

/**
 * Add a connector to the scoped MCP config through the same writer `omega mcp add` uses. Returns a
 * result with an honest follow-up note whenever the connector needs anything first: the variables to
 * set, then its setup note (an OAuth recipe with none says to run `omega mcp login`). We never
 * pretend a connector that needs a credential, a sign-in or a placeholder filled is ready to use. `folder` is what
 * `filesystem` may open: in a chat the one of the chat, when nobody says another.
 */
export function addConnector(id: string, scope: Scope = "user", io: McpCommandIo = {}, settings: Readonly<Record<string, string>> = {}, folder = id === "filesystem" ? io.cwd : undefined): AddConnectorResult {
  const entry = connectorById(id);
  if (entry === undefined) {
    const withdrawn = withdrawnConnector(id);
    return { ok: false, id, note: withdrawn !== undefined ? withdrawnConnectorNote(withdrawn) : `unknown connector "${id}"` };
  }
  let server: ReturnType<typeof connectorServerEntry>;
  try { server = connectorServerEntry(entry, settings); }
  catch { return { ok: false, id, note: "Required connector settings are missing or invalid; nothing saved." }; }
  if (folder !== undefined) {
    addMcpServer({ ...server, args: (server.args ?? []).map((arg) => (arg === "<path>" ? folder : arg)) }, scope, io);
    return { ok: true, id, note: `it may open this folder: ${folder}` };
  }
  addMcpServer(server, scope, io);
  const needs = entry.requiresEnv !== undefined && entry.requiresEnv.length > 0 ? `set ${entry.requiresEnv.join(", ")} before it works` : undefined;
  const setup = entry.setupNote ?? (entry.auth === "oauth" ? `sign in with \`omega mcp login ${entry.id}\`` : undefined);
  const note = [needs, setup].filter((part): part is string => part !== undefined).join("; ");
  return { ok: true, id, ...(note.length > 0 ? { note } : {}) };
}

/** The withdrawn recipe with this id, if the catalog withdrew one (community-package policy or sign-in). */
export function withdrawnConnector(id: string): WithdrawnConnector | undefined {
  return WITHDRAWN_CONNECTORS.find((connector) => connector.id === id);
}

/**
 * Why a withdrawn recipe is gone. A policy withdrawal also says how to add a server you have reviewed
 * as your own entry. A sign-in withdrawal does not: the catalog lists only servers the CLI can sign in
 * to with what Omega ships, so it never offers a way into one it left out, whether
 * by a recipe or by a suggested command.
 */
export function withdrawnConnectorNote(connector: WithdrawnConnector): string {
  if (connector.reason === "sign-in") {
    return `${connector.label} has no recipe: ${connector.detail ?? "`omega mcp login` cannot sign in to its server"}`;
  }
  const why =
    connector.reason === "community"
      ? `${connector.label} has no recipe: the catalog lists only servers that the app's vendor, the MCP project or Future AGI publishes, and the one it used was a community package`
      : `${connector.label} has no recipe: the reference server it used is archived upstream and gets no fixes`;
  return `${why}. To use a server you have reviewed, add it as your own entry: \`omega mcp add ${connector.id} <command> [args…]\` or \`omega mcp add ${connector.id} --url <https://…>\``;
}

export { buildFutureAgiConsoleConnectUrl, searchFutureAgiGatewayConnectors, type GatewayBrowserConnectOutcome, type GatewayConnectorSearchHit } from "./futureagi-gateway-connectors.js";
