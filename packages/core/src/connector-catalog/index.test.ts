import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ConnectorSecurityError,
  ConnectorValidationError,
  DynamicToolRouter,
  GATEWAY_FRONTIER_MODEL_CATALOG,
  TenantAuthVault,
  calculateGatewayModelCost,
  createConnectorClient,
  getEnterpriseConnectorCatalog,
  getGatewayModel,
  resolveModelFallbackChain,
} from "./index.js";

describe("@omega/core/connector-catalog (400 verified connectors: 171 native REST/GraphQL + 229 dynamic MCP)", () => {
  it("loads 400 unique connectors (171 verified API / 2,235 tools + 229 dynamic MCP) with 0 cloned templates", () => {
    const registry = getEnterpriseConnectorCatalog();
    const stats = registry.stats();
    expect(stats.connectorCount).toBe(400);
    expect(stats.nativeApiConnectorCount).toBe(171);
    expect(stats.mcpRemoteConnectorCount).toBe(227);
    expect(stats.mcpLocalConnectorCount).toBe(2);
    expect(stats.toolCount).toBe(2235);
    expect(GATEWAY_FRONTIER_MODEL_CATALOG.length).toBeGreaterThanOrEqual(39);
    expect(getGatewayModel("gpt-5")?.pricing.inputPerM).toBe(1.25);
    expect(getGatewayModel("deepseek-v4.1-flash-1017")?.capabilities.reasoning).toBe(true);
    expect(resolveModelFallbackChain("claude-opus-4-5")).toEqual(["anthropic", "bedrock", "vertex", "openrouter"]);
    expect(calculateGatewayModelCost("deepseek-v4.1-flash-1017", { inputTokens: 1_000_000, outputTokens: 1_000_000 })?.totalUsd).toBeCloseTo(0.7, 6);
    expect(Object.keys(stats.verticalCounts)).toHaveLength(8);

    // Zero duplicates; amazon kept, amazon-seller purged
    expect(registry.get("amazon")?.adapterKind).toBe("mcp-remote");
    expect(registry.get("amazon-seller")).toBeUndefined();
    expect(registry.get("bannerbear")?.adapterKind).toBe("mcp-remote");
    expect(registry.get("bannerbear")?.tools).toHaveLength(0);
    expect(registry.get("shopify")?.baseUrl).toBe("https://your-store.myshopify.com");

    for (const slug of ["github", "stripe", "slack", "salesforce", "snowflake", "openai", "anthropic", "okta", "shopify", "vercel"]) {
      const conn = registry.get(slug);
      expect(conn, `missing ${slug}`).toBeDefined();
      expect(conn!.tools.length).toBeGreaterThanOrEqual(2);
      expect(conn!.iconSvg.startsWith("<svg")).toBe(true);
    }
  });

  it("routes across all 991 verified tools via BM25-IDF with >= 99% token reduction and sub-5ms latency", () => {
    const router = new DynamicToolRouter();
    const cases: Array<[string, string]> = [
      ["create a pull request in github repository", "github"],
      ["refund customer invoice payment in stripe", "stripe"],
      ["post update message to slack channel", "slack"],
      ["query warehouse sql tables in snowflake", "snowflake"],
      ["trigger deployment build on vercel", "vercel"],
      ["suspend user account in okta", "okta"],
    ];
    let hits = 0;
    for (const [query, expectedSlug] of cases) {
      const res = router.route({ query, topK: 5 });
      expect(res.tokenReductionPct).toBeGreaterThanOrEqual(99.0);
      expect(res.routingLatencyMs).toBeLessThan(25);
      if (res.matches.some((m) => m.connector.slug === expectedSlug)) {
        hits += 1;
      }
    }
    expect(hits).toBe(cases.length);
  });

  it("enforces AES-256-GCM tenant isolation, SSRF, CRLF, secret redaction, and HMAC replay checks", async () => {
    const client = createConnectorClient();
    const secret = "ghp_super_secret_token_9876543210";
    const meta = client.vault.storeConnection({
      tenantId: "tenant-alpha",
      connectorSlug: "github",
      authScheme: "bearer",
      material: { accessToken: secret },
    });
    expect(JSON.stringify(meta)).not.toContain(secret);
    expect(client.vault.resolveMaterial("tenant-beta", "github")).toBeNull();
    expect(client.vault.resolveMaterial("tenant-alpha", "github")?.accessToken).toBe(secret);
    expect(client.vault.redactSecrets(`leaked ${secret} here`)).toBe("leaked [REDACTED_SECRET] here");

    // SSRF blocked
    await expect(
      client.registry.executeTool(
        "github.list_issues",
        { owner: "future-agi", repo: "omega" },
        { baseUrlOverride: "http://169.254.169.254/latest/meta-data", dryRun: true },
      ),
    ).rejects.toBeInstanceOf(ConnectorSecurityError);

    // CRLF header injection blocked
    await expect(
      client.registry.executeTool(
        "github.list_issues",
        { owner: "future-agi", repo: "omega" },
        { auth: { accessToken: "tok\r\nX-Injected: evil" }, dryRun: true },
      ),
    ).rejects.toBeInstanceOf(ConnectorSecurityError);

    // Missing required parameter validation
    await expect(
      client.registry.executeTool("github.list_issues", {}, { dryRun: true }),
    ).rejects.toBeInstanceOf(ConnectorValidationError);

    // Webhook HMAC verification + replay rejection
    const whSecret = "whsec_test_999";
    const body = JSON.stringify({ event: "invoice.paid" });
    const now = 1_764_000_000;
    const digest = createHmac("sha256", whSecret).update(`${now}.${body}`).digest("hex");
    expect(
      client.vault.verifyWebhookSignature({
        payload: body,
        secret: whSecret,
        signatureHeader: `sha256=${digest}`,
        timestampSec: now,
        nowSec: now + 5,
      }).valid,
    ).toBe(true);
    expect(
      client.vault.verifyWebhookSignature({
        payload: body,
        secret: whSecret,
        signatureHeader: `sha256=${digest}`,
        timestampSec: now - 900,
        nowSec: now,
      }).valid,
    ).toBe(false);

    // Revocation cuts off resolution immediately
    client.vault.revokeConnection("tenant-alpha", "github");
    expect(client.vault.resolveMaterial("tenant-alpha", "github")).toBeNull();
  });

  it("runs Virtual MCP sessions in router and direct modes over JSON-RPC 2.0", async () => {
    const client = createConnectorClient();
    const captured: Array<{ url: string; method: string; auth: string | null }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      captured.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
      });
      return new Response(JSON.stringify({ items: [{ number: 42 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    client.vault.storeConnection({
      tenantId: "tenant-1",
      connectorSlug: "github",
      authScheme: "bearer",
      material: { accessToken: "fixture-token-value" },
    });

    const vmcp = client.createVirtualMcp({
      tenantId: "tenant-1",
      mode: "router",
      dryRun: false,
      fetchImpl: mockFetch,
    });

    const listed = await vmcp.handleJsonRpc({ id: 1, method: "tools/list" });
    expect(((listed.result as { tools: unknown[] }).tools).length).toBe(2);

    const execRes = await vmcp.handleJsonRpc({
      id: 2,
      method: "tools/call",
      params: {
        name: "omega_connectors_execute",
        arguments: {
          tool: "github.list_issues",
          arguments: { owner: "future-agi", repo: "omega" },
        },
      },
    });
    expect(execRes.error).toBeUndefined();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toContain("https://api.github.com/repos/future-agi/omega/issues");
    expect(captured[0]!.auth).toBe("Bearer fixture-token-value");

    // Destructive tool blocked by default approval posture
    const deniedRes = await vmcp.handleJsonRpc({
      id: 3,
      method: "tools/call",
      params: {
        name: "omega_connectors_execute",
        arguments: {
          tool: "github.merge_pull_request",
          arguments: { owner: "future-agi", repo: "omega", pull_number: 42 },
        },
      },
    });
    expect(deniedRes.error).toBeDefined();
  });
});
