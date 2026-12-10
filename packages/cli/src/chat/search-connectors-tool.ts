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

/** Offline discovery only; a result never claims an account is connected or a tool is mounted. */
export function createSearchConnectorsTool(loadRegistry: RegistryLoader = loadGeneratedRegistry): ToolDefinition {
  return {
    name: "search_connectors",
    description: "Search the bundled OSS connector registry by app, capability or recorded tool name. " +
      "Returns ranked setup hints, not connected accounts. No network or credentials are accessed. " +
      "The /connect hint opens the existing guide; it does not connect an account.",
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
      approval: { mode: "never", reason: "Read-only search of bundled public connector metadata." }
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
      let registry: readonly SearchConnectorEntry[] | undefined;
      try {
        registry = await loadRegistry();
      } catch {
        return failure("connector_registry_unavailable", "The bundled connector registry is unavailable.");
      }
      if (!Array.isArray(registry)) {
        return failure("connector_registry_unavailable", "The bundled connector registry is unavailable.");
      }
      const terms = query.trim().toLowerCase().split(/\s+/u);
      const results = registry.map((entry) => ({ entry, score: relevance(entry, terms) }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0))
        .slice(0, Math.min(limit, 25))
        .map(({ entry }): JsonObject => ({
          id: entry.id,
          name: entry.label,
          description: entry.summary + (entry.auth === "local-setup" ? " (local setup required)" : ""),
          auth: entry.auth === "api_key" || entry.auth === "local-setup" ? "key" : entry.auth,
          connectHint: "/connect --json",
          ...(entry.tools !== undefined ? { tools: [...entry.tools] } : {})
        }));
      return { ok: true, results };
    }
  };
}
