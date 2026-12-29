/**
 * MCP server registry (`omega-mcp-registry/v0`) — the integrations moat-neutralizer.
 *
 * Instead of hand-writing hundreds of bespoke integrations, Omega rides the open MCP ecosystem:
 * the same `tool` surface the agent already speaks can be backed by any of the 270+ published MCP
 * servers. This module supplies (1) a CURATED, typed catalog of well-known servers a user/operator
 * can pick from by id, and (2) `connectAndRegisterMcpServer`, which connects through the REAL
 * `mcp.ts` client, lists the server's tools, and registers them as namespaced Omega tools into a
 * `ToolRegistry`.
 *
 * FAIL-CLOSED: only servers in the curated catalog OR an explicit caller allowlist may connect. An
 * unknown / un-allowlisted server id is rejected before any process is spawned or socket opened.
 * This is deterministic and governed: the catalog is a frozen constant, and namespacing prevents
 * tool-name collisions across servers.
 *
 * This module COMPOSES `mcp.ts` (`McpStdioClient`, `McpHttpClient`, `importMcpTools`) and
 * `tools.ts` (`ToolRegistry`). It does NOT reimplement the MCP wire protocol.
 */
import {
  McpHttpClient,
  McpStdioClient,
  importMcpTools, mcpHttpErrorDetails,
  type ImportMcpToolsOptions,
  type McpToolInputRounds,
  type McpClient
} from "./mcp.js";
import { MCP_SERVER_CATALOG } from "./mcp-registry-catalog.generated.js"; import { noteToolSource } from "./registered-tool-name.js";
import type { ToolRegistry } from "./tools.js";
import type { ToolDefinition } from "./types.js";

export const OMEGA_MCP_REGISTRY_PROTOCOL = "omega-mcp-registry/v0" as const;

/** How Omega reaches a given MCP server. `stdio` spawns a local process; `http` posts to a URL. */
export type McpServerTransport = "stdio" | "http";

/**
 * A curated, well-known MCP server. This is a deterministic DESCRIPTOR, not a live connection: it
 * names the server, says how to reach it, and documents what it does so an operator can pick it.
 */
export interface McpCatalogServer {
  /** Stable, namespace-safe id (also the default tool namespace), e.g. `filesystem`. */
  readonly id: string;
  /** Human-facing display name. */
  readonly name: string;
  /** One-line description of the capability surface the server exposes. */
  readonly description: string;
  /** Transport used to reach the server. */
  readonly transport: McpServerTransport;
  /** For `stdio`: the command to spawn (e.g. `npx`). Required iff `transport === "stdio"`. */
  readonly command?: string;
  /** For `stdio`: arguments passed to the command. */
  readonly args?: readonly string[];
  /** For `http`: the Streamable-HTTP endpoint URL. Required iff `transport === "http"`. */
  readonly url?: string;
  /**
   * Whether the server is operated by a trusted first/second party. Drives MCP tool annotation
   * trust (read-only hints honored, lower approval friction). Default-false everywhere = fail-safe.
   */
  readonly trusted?: boolean;
  /**
   * How a HOSTED (`http`) server authenticates the caller. `oauth` ⇒ the customer runs the
   * authorize→token flow (`/os/connectors/:id/oauth/*`) and the minted access token is injected as
   * `Authorization: Bearer`; `api_key` ⇒ a customer-supplied key is injected the same way; `none` ⇒
   * the endpoint is open. Absent on `stdio` descriptors (local process — no per-caller HTTP auth).
   * This only DECLARES the requirement so a UI can drive the right connect flow; it never carries a value.
   */
  readonly auth?: "oauth" | "api_key" | "none";
  /**
   * `true` for a REMOTE SaaS MCP endpoint the customer reaches over the network and runs NOTHING
   * locally (the one-click hosted-connector target). Implies `transport === "http"`. Absent/false for
   * the local `stdio` servers and any self-hosted http endpoint an operator vouches for.
   */
  readonly hosted?: boolean;
  /** Free-form tags for discovery / filtering (e.g. `["filesystem", "local"]`). */
  readonly tags?: readonly string[];
}

/**
 * The curated catalog of well-known MCP servers. A deterministic, frozen constant — the same input
 * always yields the same servers in the same order. These are the servers an operator may pick from
 * by id without supplying their own allowlist.
 *
 * GENERATED: the entries live in `mcp-registry-catalog.generated.ts`, which
 * `scripts/connectors/oss-registry/generate.mjs` writes from the shared connector catalog's public
 * subset (the pinned bundle) merged with that generator's overlay. Edit the overlay, not the module;
 * `pnpm docs:generated-check` fails when the module is stale. The ids listed before the shared
 * catalog existed keep their transport, command, args, url, auth, hosted and trusted values: the
 * generator refuses a bundle that would change them.
 *
 * Publishers (the community-package policy): every entry is the vendor's own server, a
 * maintained reference server of the MCP project, or a Future AGI server. Community packages and
 * archived reference servers are never listed; reach one through the caller `allowlist` instead.
 *
 * NOTE: descriptors only. Listing a server here does NOT auto-connect it; an explicit
 * `connectAndRegisterMcpServer` call (or the equivalent) is always required, and untrusted servers
 * keep their high-risk, approval-gated tool annotations (see `mcp.ts`).
 */
export { MCP_SERVER_CATALOG };

/** Look up a curated catalog server by id. Returns `undefined` when the id is not in the catalog. */
export function getCatalogServer(id: string): McpCatalogServer | undefined {
  return MCP_SERVER_CATALOG.find((server) => server.id === id);
}

/** A frozen index of the catalog by id, for O(1) lookups and deterministic iteration. */
export function catalogServerIds(): readonly string[] {
  return MCP_SERVER_CATALOG.map((server) => server.id);
}

/**
 * Merge dynamically-registered (e.g. pay-to-BUILT) servers with the curated catalog into the single
 * "available connectors" list a connectors surface serves. Built servers append AFTER the curated ones,
 * de-duplicated by id with the DYNAMIC entry winning (a built server may shadow a same-id catalog stub —
 * the operator-provided one is authoritative, mirroring `resolveAllowedServer`'s allowlist precedence).
 * Pure + deterministic: identical inputs always yield the same ordered list.
 */
export function mergeMcpCatalog(dynamic: readonly McpCatalogServer[] = []): readonly McpCatalogServer[] {
  const byId = new Map<string, McpCatalogServer>();
  for (const server of MCP_SERVER_CATALOG) {
    byId.set(server.id, server);
  }
  for (const server of dynamic) {
    byId.set(server.id, server);
  }
  return [...byId.values()];
}

export interface ConnectAndRegisterOptions {
  /**
   * Reuse discovery on the client this registration creates. An injected client keeps its own settings.
   * @default false
   */
  readonly cacheToolsList?: boolean;
  /**
   * Runs each registered tool's `tools/call` in place of the plain call (`ImportMcpToolsOptions.inputRounds`), such as a
   * managed run's `createManagedMcpInputRounds`; pass its `elicitation` to the client you inject as `client`.
   */
  readonly inputRounds?: McpToolInputRounds;
  /**
   * Tool namespace prefix. Defaults to `<serverId>.` so tools from different servers cannot collide
   * (e.g. `filesystem.read_file` vs `git.read_file`). A trailing separator is added if missing.
   */
  readonly namespace?: string;
  /**
   * Additional allowlisted server descriptors NOT in the curated catalog. A server is only allowed
   * to connect if it is in the curated catalog OR appears here. Anything else is rejected
   * (fail-closed). Useful for self-hosted / private MCP servers an operator explicitly vouches for.
   */
  readonly allowlist?: readonly McpCatalogServer[];
  /**
   * Inject a pre-built client (e.g. a fake/in-memory client in tests, or a shared pooled client).
   * When provided, NO real process is spawned and NO socket is opened — the allowlist is still
   * enforced against the requested server id.
   */
  readonly client?: McpClient;
  /** Explicit `stdio` grants added to a fixed platform environment; no other daemon variables are inherited. */
  readonly env?: Record<string, string>;
  /** Working directory for `stdio` servers. */
  readonly cwd?: string;
  /** Bearer token shortcut for `http` servers → `Authorization: Bearer <token>`. */
  readonly authToken?: string;
  /** Extra headers for `http` servers. */
  readonly headers?: Record<string, string>;
  /** Injectable fetch for `http` servers (tests / proxies). */
  readonly fetch?: typeof fetch;
  /** Per-request timeout passed to the underlying MCP client. */
  readonly requestTimeoutMs?: number;
  /**
   * Load this server's tools on demand through the provider's own tool search: `true` for every tool, or a list of the
   * server's own tool names (before the namespace). Only a provider with `toolSearch` acts on it. `[]` defers nothing; names the server does not
   * offer are ignored. Default: none.
   */
  readonly deferLoading?: boolean | readonly string[];
}

export interface ConnectAndRegisterResult {
  readonly protocol: typeof OMEGA_MCP_REGISTRY_PROTOCOL;
  /** The resolved server descriptor that was connected. */
  readonly server: McpCatalogServer;
  /** Whether the server came from the curated catalog (`true`) or a caller allowlist (`false`). */
  readonly fromCatalog: boolean;
  /** The namespace prefix applied to every registered tool name. */
  readonly namespace: string;
  /** The MCP client used (the injected one, or a freshly constructed real client). */
  readonly client: McpClient;
  /** The tools that were registered into the supplied `ToolRegistry`, in catalog order. */
  readonly tools: readonly ToolDefinition[];
  /** Namespaced names of the registered tools (parallel to `tools`). */
  readonly toolNames: readonly string[];
}

/**
 * Thrown when asked to connect an MCP server that is neither in the curated catalog nor on the caller's
 * allowlist. Nothing is spawned.
 */
export class McpServerNotAllowedError extends Error {
  /** `serverId` is the refused id and `allowedIds` the ids that would have been accepted. */
  constructor(
    public readonly serverId: string,
    public readonly allowedIds: readonly string[]
  ) {
    super(
      `MCP server "${serverId}" is not allowed: it is not in the curated catalog or the caller allowlist. ` +
        `Allowed ids: ${allowedIds.length > 0 ? allowedIds.join(", ") : "(none)"}.`
    );
    this.name = "McpServerNotAllowedError";
  }
}

/**
 * Resolve a server id against the fail-closed allowlist (catalog ∪ caller allowlist). Throws
 * `McpServerNotAllowedError` when the id is unknown. Returned `fromCatalog` records the provenance.
 * The caller allowlist takes precedence over the catalog for the same id (operator override).
 */
export function resolveAllowedServer(
  serverId: string,
  allowlist: readonly McpCatalogServer[] = []
): { readonly server: McpCatalogServer; readonly fromCatalog: boolean } {
  const fromAllowlist = allowlist.find((server) => server.id === serverId);
  if (fromAllowlist !== undefined) {
    return { server: fromAllowlist, fromCatalog: false };
  }
  const fromCatalog = getCatalogServer(serverId);
  if (fromCatalog !== undefined) {
    return { server: fromCatalog, fromCatalog: true };
  }
  const allowedIds = [...allowlist.map((server) => server.id), ...catalogServerIds()];
  throw new McpServerNotAllowedError(serverId, allowedIds);
}

/**
 * Connect to an allowlisted MCP server, list its tools through the real `mcp.ts` client, and
 * register them (namespaced) into `toolRegistry`. Fail-closed: a server id that is neither in the
 * curated catalog nor the caller allowlist throws `McpServerNotAllowedError` before any client is
 * constructed.
 *
 * `serverOrId` may be a catalog/allowlist id (string) or a full descriptor (which must still be
 * present in the allowlist by id — descriptors are not a way to bypass the allowlist).
 *
 * @remarks Security: a stdio server is started as a local process with your user's permissions. Its
 * tools are imported as untrusted (`high` risk, approval required) unless the catalog or allowlist
 * entry sets `trusted: true`.
 */
export async function connectAndRegisterMcpServer(
  serverOrId: string | McpCatalogServer,
  toolRegistry: ToolRegistry,
  options: ConnectAndRegisterOptions = {}
): Promise<ConnectAndRegisterResult> {
  const requestedId = typeof serverOrId === "string" ? serverOrId : serverOrId.id;
  const { server, fromCatalog } = resolveAllowedServer(requestedId, options.allowlist ?? []);

  const namespace = normalizeNamespace(options.namespace ?? `${server.id}.`);
  // Validated before any client is built.
  const deferLoading: unknown = Object.hasOwn(options, "deferLoading") ? options.deferLoading : undefined;
  if (deferLoading !== undefined && typeof deferLoading !== "boolean" &&
      !(Array.isArray(deferLoading) && deferLoading.every((name: unknown) => typeof name === "string" && name !== ""))) {
    throw new TypeError(`MCP server "${server.id}": deferLoading must be true, false or a list of the server's tool names.`);
  }
  const injectedClient = options.client !== undefined;
  const client = options.client ?? createClientForServer(server, options);

  const importOptions: ImportMcpToolsOptions = {
    namePrefix: namespace,
    source: server.id,
    ...(server.trusted !== undefined ? { trustedServer: server.trusted } : {}),
    ...(options.inputRounds !== undefined ? { inputRounds: options.inputRounds } : {}),
    ...(deferLoading !== undefined ? { deferLoading: typeof deferLoading === "boolean" ? deferLoading : [...(deferLoading as string[])] } : {})
  };

  // If listing tools fails (connect timeout / handshake error), a FRESHLY-CONSTRUCTED client has already spawned
  // its stdio child (or opened its HTTP session) — close it before rethrowing so a failed mount never leaks a
  // zombie process. An INJECTED client is the caller's to own (the OAuth brokered client), so leave it be.
  let tools: ToolDefinition[];
  try {
    tools = await importMcpTools(client, importOptions);
  } catch (error) {
    if (injectedClient) throw error;
    explainRefusedSignIn(error, server.id, options);
    await client.close?.();
    throw error;
  }
  for (const tool of tools) {
    noteToolSource(tool, `mcp:${server.id}`); toolRegistry.register(tool);
  }

  return {
    protocol: OMEGA_MCP_REGISTRY_PROTOCOL,
    server,
    fromCatalog,
    namespace,
    client,
    tools,
    toolNames: tools.map((tool) => tool.name)
  };
}

/** Build the real `mcp.ts` client for a descriptor. Validates transport-specific required fields. */
function createClientForServer(server: McpCatalogServer, options: ConnectAndRegisterOptions): McpClient {
  const cacheToolsList = Object.hasOwn(options, "cacheToolsList") && options.cacheToolsList === true;
  if (server.transport === "stdio") {
    if (server.command === undefined || server.command.trim() === "") {
      throw new Error(`MCP server "${server.id}" uses stdio transport but has no command.`);
    }
    return new McpStdioClient({
      cacheToolsList,
      command: server.command,
      ...(server.args !== undefined ? { args: server.args } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {})
    });
  }
  if (server.url === undefined || server.url.trim() === "") {
    throw new Error(`MCP server "${server.id}" uses http transport but has no url.`);
  }
  return new McpHttpClient({
    cacheToolsList,
    url: server.url,
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.authToken !== undefined ? { authToken: options.authToken } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {})
  });
}

/** Ensure the namespace ends with a single separator so prefixed names read `ns.tool`. */
function normalizeNamespace(namespace: string): string {
  if (namespace === "") {
    return "";
  }
  return /[._:/-]$/.test(namespace) ? namespace : `${namespace}.`;
}

/** Adds to a 401 which server refused and what to pass, on the same error object, so its class and recorded details stay. */
function explainRefusedSignIn(error: unknown, serverId: string, options: ConnectAndRegisterOptions): void {
  if (!(error instanceof Error) || mcpHttpErrorDetails(error)?.status !== 401) return;
  const given = Object.hasOwn(options, "authToken") && options.authToken !== undefined ? "authToken" : Object.hasOwn(options, "headers") && options.headers !== undefined ? "headers" : undefined;
  const { message: before, stack } = error; // read first: Node writes the stack when it is first read, with the message of that moment
  error.message = before + (given === undefined
    ? ` MCP server "${serverId}" needs a key or access token: pass it as authToken.`
    : ` MCP server "${serverId}" did not accept the ${given} you passed.`);
  if (stack !== undefined) error.stack = stack.replace(before, () => error.message);
}
