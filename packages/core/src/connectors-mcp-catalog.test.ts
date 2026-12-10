import { describe, expect, it } from "vitest";
import { OMEGA_CONNECTOR_CATALOG, listOmegaConnectors, getOmegaConnector } from "./connectors.js";
import { catalogServerIds, getCatalogServer } from "./mcp-registry.js";

describe("connector catalog ⇄ MCP allowlist consistency (P-11)", () => {
  it("every connector.mcpAllowlistId resolves to an allowlisted MCP server", () => {
    const allowlist = new Set(catalogServerIds());
    const mapped = OMEGA_CONNECTOR_CATALOG.filter((c) => c.mcpAllowlistId !== undefined);
    expect(mapped.length).toBeGreaterThan(0);
    for (const connector of mapped) {
      expect(allowlist.has(connector.mcpAllowlistId!)).toBe(true);
      expect(getCatalogServer(connector.mcpAllowlistId!)).toBeDefined();
    }
  });

  it("ships the full managed integration surface as archetypes (no market names in ids/names)", () => {
    const integrations = listOmegaConnectors({ kind: "integration" });
    const categories = new Set(integrations.map((c) => c.category));
    // Every managed-offering category is represented.
    for (const category of ["productivity", "dev-tools", "crm", "ticketing", "data", "storage", "observability", "messaging"]) {
      expect(categories.has(category)).toBe(true);
    }
    // Archetypal naming only — no known market-player tokens leak into product copy (ids/names/summaries).
    const banned = /\b(slack|github|gitlab|sentry|notion|jira|salesforce|hubspot|zendesk|snowflake|postgres|gdrive|google\s?drive|linear)\b/i;
    for (const c of integrations) {
      expect(`${c.id} ${c.name} ${c.summary}`).not.toMatch(banned);
    }
  });

  it("launches the Python reference servers with uvx (their npm packages do not exist)", () => {
    // @modelcontextprotocol/server-{git,fetch,time} return 404 on the npm registry; the maintained
    // reference servers are published on PyPI as mcp-server-<name>.
    for (const id of ["git", "fetch", "time"]) {
      const server = getCatalogServer(id);
      expect(server?.command, id).toBe("uvx");
      expect(server?.args, id).toEqual([`mcp-server-${id}`]);
    }
    // The TypeScript reference servers stay on npx.
    expect(getCatalogServer("filesystem")?.command).toBe("npx");
    expect(getCatalogServer("memory")?.args).toEqual(["-y", "@modelcontextprotocol/server-memory"]);
  });

  it("points no connector at a catalog server upstream archived, or at one the OSS registry leaves out", () => {
    // Archived reference servers, and the hosted servers the shared catalog's OSS registry leaves out
    // because they sign in only clients that register themselves.
    const removed = new Set(["gitlab", "slack", "gdrive", "postgres", "sqlite", "sentry", "sentry-remote", "linear", "notion"]);
    for (const connector of OMEGA_CONNECTOR_CATALOG) {
      expect(removed.has(connector.mcpAllowlistId ?? ""), connector.id).toBe(false);
    }
    // No catalog server the CLI can sign in to fronts these archetypes: they are account connectors,
    // never flagged connectable (Sentry's hosted server left the catalog with sentry-remote).
    for (const id of ["integration.workspace-docs", "integration.cloud-drive", "integration.data-warehouse", "integration.team-messaging", "integration.error-tracking"]) {
      const connector = getOmegaConnector(id);
      expect(connector?.mcpAllowlistId, id).toBeUndefined();
      expect(connector?.tags ?? [], id).toContain("account-connector");
    }
    // With no server to mount, Error Tracking is a declaration only, so a filter on shipped connectors skips it.
    expect(getOmegaConnector("integration.error-tracking")).toMatchObject({ status: "planned" });
    expect(listOmegaConnectors({ status: "available" }).map((c) => c.id)).not.toContain("integration.error-tracking");
  });

  it("MCP-backed connectors are flagged connectable; account connectors are not", () => {
    const codeHost = getOmegaConnector("integration.code-host");
    expect(codeHost?.mcpAllowlistId).toBe("github");
    expect(codeHost?.tags ?? []).toContain("connectable");
    // A mounted server's tools keep the server's own names, so the entry names no fixed tool.
    expect(codeHost).toMatchObject({ status: "available" });
    expect(codeHost?.tools).toBeUndefined();
    const crm = getOmegaConnector("integration.crm");
    expect(crm?.mcpAllowlistId).toBeUndefined();
    expect(crm?.tags ?? []).toContain("account-connector");
    // No personal-integrations controller ships, so an account connector is a declaration only.
    expect(crm).toMatchObject({ status: "planned", plannedTools: ["integration_fetch", "integration_action"] });
    expect(crm?.tools).toBeUndefined();
  });
});
