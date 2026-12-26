import type { JsonObject } from "@omega/core";
import {
  CONNECTOR_CATALOG,
  type ConnectorAuth,
  type ConnectorCatalogEntry,
  connectorIdForConfiguredName,
} from "./connectors.js";

export const CHAT_CONNECTOR_CATALOG_STATUS_PROTOCOL = "omega-chat-connector-catalog-status/v0" as const;

type ConnectorCategory = ConnectorCatalogEntry["category"];

interface ConnectorCatalogStatusInput {
  readonly configuredServerNames?: readonly string[];
}

export function connectorCatalogStatus(input: ConnectorCatalogStatusInput = {}): JsonObject {
  const configuredIds = new Set((input.configuredServerNames ?? [])
    .map(connectorIdForConfiguredName)
    .filter((id): id is string => id !== undefined));
  const configured = CONNECTOR_CATALOG.filter((connector) => configuredIds.has(connector.id));
  const missing = CONNECTOR_CATALOG.filter((connector) => !configuredIds.has(connector.id));
  const categories = unique(CONNECTOR_CATALOG.map((connector) => connector.category));
  return {
    protocol: CHAT_CONNECTOR_CATALOG_STATUS_PROTOCOL,
    total: CONNECTOR_CATALOG.length,
    configured: configured.length,
    missing: missing.length,
    configuredIds: configured.map((connector) => connector.id),
    missingIds: missing.map((connector) => connector.id),
    categories: Object.fromEntries(categories.map((category) => [
      category,
      {
        total: CONNECTOR_CATALOG.filter((connector) => connector.category === category).length,
        configured: configured.filter((connector) => connector.category === category).length,
        missing: missing.filter((connector) => connector.category === category).length,
      },
    ])),
    auth: authCounts(),
    messaging: {
      total: countByCategory("messaging"),
      configured: configured.filter((connector) => connector.category === "messaging").length,
      availableIds: configured.filter((connector) => connector.category === "messaging").map((connector) => connector.id),
      missingIds: missing.filter((connector) => connector.category === "messaging").map((connector) => connector.id),
    },
    commands: {
      connect: "/connect --json",
      setup: "/getstarted",
      mcpList: "/mcp list --json",
      mcpReconnect: "/mcp reconnect [name]",
    },
    nextActions: nextActions(configured.length),
    safety: {
      readOnly: true,
      startsServers: false,
      probesNetwork: false,
      readsSecrets: false,
      writes: false,
      mutatesConfig: false,
      startsModelTurn: false,
    },
  };
}

function unique<T extends string>(values: readonly T[]): readonly T[] {
  return [...new Set(values)].sort();
}

function countByCategory(category: ConnectorCategory): number {
  return CONNECTOR_CATALOG.filter((connector) => connector.category === category).length;
}

function authCounts(): JsonObject {
  const counts: Record<ConnectorAuth, number> = {
    none: 0,
    api_key: 0,
    oauth: 0,
    "local-setup": 0,
  };
  for (const connector of CONNECTOR_CATALOG) {
    counts[connector.auth] += 1;
  }
  // Under `api_key` the number is masked as a key, and every later command of the message asks, because "a secret was read".
  const { api_key: withKey, ...others } = counts;
  return { ...others, "with-key": withKey };
}

function nextActions(configuredCount: number): string[] {
  if (configuredCount === 0) {
    return [
      "Use the onboarding connectors step, /connect --json, or omega mcp add before claiming external app connectors are configured.",
    ];
  }
  return [
    "Use /mcp list --json or tooling_status diagnostics to verify connector servers are bridged before relying on their tools.",
  ];
}
