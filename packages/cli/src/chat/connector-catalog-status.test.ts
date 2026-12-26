import { describe, expect, it } from "vitest";
import { CONNECTOR_CATALOG } from "./connectors.js";
import { screenToolResultSecrets } from "@omega/core";
import { connectorCatalogStatus } from "./connector-catalog-status.js";

describe("connectorCatalogStatus", () => {
  it("holds nothing that the model's screen takes for a secret", () => {
    const { value, redactions } = screenToolResultSecrets(connectorCatalogStatus());
    expect(redactions).toBe(0);
    expect(value).toMatchObject({ auth: { "with-key": expect.any(Number) }, safety: { readsSecrets: false } });
  });

  it("summarizes configured connector coverage without starting servers", () => {
    const out = connectorCatalogStatus({
      configuredServerNames: ["notion", "LINE", "playwright"],
    }) as unknown as {
      readonly protocol: string;
      readonly total: number;
      readonly configured: number;
      readonly configuredIds: readonly string[];
      readonly categories: {
        readonly messaging: { readonly total: number; readonly configured: number };
        readonly productivity: { readonly total: number; readonly configured: number };
      };
      readonly messaging: { readonly configured: number; readonly availableIds: readonly string[] };
      readonly commands: { readonly connect: string; readonly mcpList: string };
      readonly safety: { readonly startsServers: boolean; readonly probesNetwork: boolean; readonly writes: boolean };
    };

    expect(out).toMatchObject({
      protocol: "omega-chat-connector-catalog-status/v0",
      total: CONNECTOR_CATALOG.length,
      configured: 3,
      configuredIds: ["line", "notion", "playwright"],
      commands: {
        connect: "/connect --json",
        mcpList: "/mcp list --json",
      },
      safety: {
        startsServers: false,
        probesNetwork: false,
        writes: false,
      },
    });
    // feishu, line, sms, dingtalk and buffer (slack remains withdrawn for sign-in).
    expect(out.categories.messaging).toMatchObject({ total: 5, configured: 1 });
    expect(out.categories.messaging.total).toBe(CONNECTOR_CATALOG.filter((c) => c.category === "messaging").length);
    expect(out.categories.productivity.configured).toBe(1);
    expect(out.messaging).toMatchObject({
      configured: 1,
      availableIds: ["line"],
    });
  });

  it("returns setup guidance when no connectors are configured", () => {
    const out = connectorCatalogStatus() as unknown as {
      readonly configured: number;
      readonly nextActions: readonly string[];
    };

    expect(out.configured).toBe(0);
    expect(out.nextActions.join(" ")).toContain("onboarding connectors step");
  });

  it("canonicalizes imported MCP server aliases before counting configured connectors", () => {
    const out = connectorCatalogStatus({
      configuredServerNames: ["notion-mcp", "github-mcp", "Browser", "web-fetch", "unknown-local"],
    }) as unknown as {
      readonly configured: number;
      readonly configuredIds: readonly string[];
      readonly categories: {
        readonly dev: { readonly configured: number };
        readonly productivity: { readonly configured: number };
        readonly search: { readonly configured: number };
      };
    };

    expect(out.configured).toBe(4);
    expect(out.configuredIds).toEqual(["notion", "github", "fetch", "playwright"]);
    expect(out.categories.dev.configured).toBe(2);
    expect(out.categories.productivity.configured).toBe(1);
    expect(out.categories.search.configured).toBe(1);
  });
});
