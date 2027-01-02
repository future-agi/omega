import { withBuiltInToolIdentity, type JsonObject, type ToolDefinition } from "@omega/core";
import type { ConnectorCatalogEntry } from "./connectors.js";

export type SearchConnectorEntry = Pick<ConnectorCatalogEntry, "id" | "label" | "summary" | "auth"> & {
  readonly tools?: readonly string[];
};
type RegistryLoader = () => readonly SearchConnectorEntry[] | undefined | Promise<readonly SearchConnectorEntry[] | undefined>;

// Import data only: connectors.ts also imports the MCP configuration writer.
const loadGeneratedRegistry: RegistryLoader = async () =>
  (await import("./connector-recipes.generated.js")).CONNECTOR_CATALOG;

function failure(code: string, message: string): JsonObject {
  return { ok: false, error: { code, message } };
}

function relevance(entry: SearchConnectorEntry, terms: readonly string[]): number {
  const names = [entry.id.toLowerCase(), entry.label.toLowerCase()];
  const tools = (entry.tools ?? []).map((name) => name.toLowerCase());
  const summary = entry.summary.toLowerCase();
  let total = 0;
  for (const term of terms) {
    const score = Math.max(
      ...names.map((name) => name === term ? 100 : name.startsWith(term) ? 60 : name.includes(term) ? 40 : 0),
      ...tools.map((name) => name === term ? 80 : name.includes(term) ? 30 : 0),
      summary.includes(term) ? 10 : 0
    );
    if (score === 0) return 0;
    total += score;
  }
  return total;
}

export interface SearchConnectorsToolOptions {
  /** When supplied and permitted by the gateway guard, augments bundled recipes with live gateway connector & tool search. */
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: Pick<ChatConfig, "gateway">;
  readonly benchmarkIsolated?: boolean;
  readonly sessionDisabled?: boolean | (() => boolean);
  readonly fetchImpl?: typeof fetch;
  /** Test seam for injecting live gateway connector search. */
  readonly gatewaySearch?: typeof searchFutureAgiGatewayConnectors;
}

/** Discovery over bundled OSS recipes, augmented with live Future AGI Gateway search when signed in. */
export function createSearchConnectorsTool(
  loadRegistry: RegistryLoader = loadGeneratedRegistry,
  options?: SearchConnectorsToolOptions
): ToolDefinition {
  return {
    name: "search_connectors",
    description: "Search the bundled OSS connector registry (and live Future AGI Gateway catalog when signed in) " +
      "by app, capability or recorded tool name. Falls back cleanly to offline recipes when logged out.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, default: 10, description: "Maximum results; clamped to 25." }
      },
      required: ["query"],
      additionalProperties: false
    },
    annotations: withBuiltInToolIdentity("search_connectors", {
      title: "Search connectors", readOnly: true, risk: "low",
      approval: { mode: "never", reason: "Read-only search of bundled public connector metadata and signed-in gateway catalog." }
    }),
    async execute(input): Promise<JsonObject> {
      const query = Object.prototype.hasOwnProperty.call(input, "query") ? input.query : undefined;
      if (typeof query !== "string" || query.trim() === "") {
        return failure("invalid_query", "A non-empty query is required.");
      }
      const limit = Object.prototype.hasOwnProperty.call(input, "limit") ? input.limit : 10;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
        return failure("invalid_limit", "Limit must be a positive integer.");
      }
      const maxResults = Math.min(limit, 25);
      const isSessionDisabled =
        typeof options?.sessionDisabled === "function"
          ? options.sessionDisabled()
          : options?.sessionDisabled === true;
      const shouldQueryGateway =
        !isSessionDisabled && (options?.gatewaySearch !== undefined || options?.env !== undefined);
      const gatewayHits: readonly GatewayConnectorSearchHit[] | undefined = shouldQueryGateway
        ? await (options?.gatewaySearch ?? searchFutureAgiGatewayConnectors)({
            query: query.trim(),
            limit: maxResults,
            ...(options?.config !== undefined ? { config: options.config } : {}),
            ...(options?.benchmarkIsolated !== undefined ? { benchmarkIsolated: options.benchmarkIsolated } : {}),
            ...(options?.sessionDisabled !== undefined ? { sessionDisabled: options.sessionDisabled } : {}),
            ...(options?.env !== undefined ? { env: options.env } : {}),
            ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {})
          }).catch(() => undefined)
        : undefined;
      let registry: readonly SearchConnectorEntry[] | undefined;
      try {
        registry = await loadRegistry();
      } catch {
        if (gatewayHits === undefined || gatewayHits.length === 0) {
          return failure("connector_registry_unavailable", "The bundled connector registry is unavailable.");
        }
        registry = [];
      }
      if (!Array.isArray(registry)) {
        if (gatewayHits === undefined || gatewayHits.length === 0) {
          return failure("connector_registry_unavailable", "The bundled connector registry is unavailable.");
        }
        registry = [];
      }
      const terms = query.trim().toLowerCase().split(/\s+/u);
      const offlineResults: JsonObject[] = registry.map((entry) => ({ entry, score: relevance(entry, terms) }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0))
        .slice(0, maxResults)
        .map(({ entry }): JsonObject => ({
          id: entry.id,
          name: entry.label,
          description: entry.summary + (entry.auth === "local-setup" ? " (local setup required)" : ""),
          auth: entry.auth === "api_key" || entry.auth === "local-setup" ? "key" : entry.auth,
          connectHint: "/connect --json",
          ...(entry.tools !== undefined ? { tools: [...entry.tools] } : {})
        }));
      if (gatewayHits === undefined || gatewayHits.length === 0) {
        return { ok: true, results: offlineResults };
      }
      const seen = new Set<string>();
      const combined: JsonObject[] = [];
      for (const hit of gatewayHits) {
        const key = hit.id.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        combined.push({
          id: hit.id,
          name: hit.name,
          description: hit.description,
          auth: hit.auth,
          connectHint: hit.connectHint,
          source: hit.source,
          ...(hit.connected !== undefined ? { connected: hit.connected } : {}),
          ...(hit.tools !== undefined && hit.tools.length > 0 ? { tools: [...hit.tools] } : {})
        });
      }
      for (const item of offlineResults) {
        const id = typeof item.id === "string" ? item.id.toLowerCase() : "";
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        combined.push(item);
      }
      return { ok: true, results: combined.slice(0, maxResults) };
    }
  };
}

import type { ChatConfig } from "./config.js";
import { searchFutureAgiGatewayConnectors, type GatewayConnectorSearchHit } from "./futureagi-gateway-connectors.js";
