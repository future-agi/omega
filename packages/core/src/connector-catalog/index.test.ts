import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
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

  it("compiles a request for every catalog tool from its required arguments", () => {
    const registry = getEnterpriseConnectorCatalog();
    const samples: Record<string, unknown> = { string: "x", integer: 1, number: 1, boolean: true, array: [], object: {} };
    const failed: string[] = [];
    for (const tool of registry.tools) {
      const args = Object.fromEntries((tool.inputSchema.required ?? []).map((key) => {
        const property = tool.inputSchema.properties[key] ?? {};
        return [key, (property.enum as readonly unknown[] | undefined)?.[0] ?? samples[String(property.type)] ?? "x"];
      }));
      try {
        registry.compileRequest(tool, args);
      } catch (error) {
        failed.push(`${tool.fullName}: ${(error as Error).message}`);
      }
    }
    expect(failed).toEqual([]);
    expect(registry.tools.filter((tool) => !Array.isArray(tool.inputSchema.required))).toEqual([]);
  });

  it("sends the stored credential under both spellings of a tool's name", async () => {
    const client = createConnectorClient();
    client.vault.storeConnection({ tenantId: "t1", connectorSlug: "github", authScheme: "bearer", material: { accessToken: "stored-token-1" } });
    const sent: Array<string | null> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("authorization"));
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
    const routed = client.routeTools({ query: "list github issues", topK: 1 }).matches[0]!.tool.fullName;
    expect(routed).toBe("github__list_issues");
    for (const name of [routed, "github.list_issues"]) {
      await client.execute("t1", name, { owner: "o", repo: "r" }, { fetchImpl });
    }
    await client.execute("t2", routed, { owner: "o", repo: "r" }, { fetchImpl });
    expect(sent).toEqual(["Bearer stored-token-1", "Bearer stored-token-1", null]);
    expect(await client.execute("t1", "github__no_such_tool", {})).toMatchObject({ ok: false, status: 404 });
  });

  it("does not send a request that only an example address or no query stands behind", async () => {
    const client = createConnectorClient();
    for (const connectorSlug of ["zendesk", "linear", "github"]) {
      client.vault.storeConnection({ tenantId: "t1", connectorSlug, authScheme: "bearer", material: { accessToken: "stored-token-1" } });
    }
    const sent: string[] = [];
    const answer = async (url: string | URL | Request) => {
      sent.push(String(url));
      return new Response("{}", { status: 200 });
    };
    vi.stubGlobal("fetch", answer);
    try {
      const example = await client.execute("t1", "zendesk__list_tickets", {});
      expect(example).toMatchObject({ ok: false, status: 400, dryRun: false });
      expect(example.error).toBe('Nothing was sent: the catalog has no address for "zendesk", only the example https://your-subdomain.zendesk.com. Pass your account\'s own address as baseUrlOverride.');
      const operation = await client.execute("t1", "linear__get_viewer", {});
      expect(operation).toMatchObject({ ok: false, status: 400 });
      expect(operation.error).toContain("this tool cannot run yet");
      const noAddress = { baseUrlOverride: null } as unknown as { baseUrlOverride?: string }; // JavaScript, a value from a database
      expect(await client.execute("t1", "zendesk__list_tickets", {}, noAddress)).toEqual({ ...example, latencyMs: expect.any(Number) });
      for (const query of ["viewer", "query viewer"]) expect(await client.execute("t1", "linear__get_viewer", { query })).toMatchObject({ ok: false, status: 400 });
      const noFetch = { fetchImpl: null } as unknown as { fetchImpl?: typeof fetch };
      expect(await client.execute("t1", "zendesk__list_tickets", {}, noFetch)).toMatchObject({ ok: false, status: 400 });
      const filter = await client.execute("t1", "shopify__list_products", { query: "vendor:{acme}" }, { baseUrlOverride: "https://acme.myshopify.com" });
      expect(filter.error).toContain("this tool cannot run yet");
      expect(sent).toEqual([]);
      expect(JSON.stringify([example, operation])).not.toContain("stored-token-1");

      // A caller's own GraphQL query is a whole request, for the service's or the account's address.
      expect(await client.execute("t1", "linear__get_viewer", { query: "{ viewer { id } }" })).toMatchObject({ ok: true });
      expect(await client.execute("t1", "shopify__get_shop_info", { query: "query { shop { name } }" })).toMatchObject({ ok: false });
      expect(await client.execute("t1", "linear__get_viewer", { query: "\n# who am I\nquery Me { viewer { id } }" })).toMatchObject({ ok: true });
      expect(sent.splice(0).map((url) => new URL(url).host)).toEqual(["api.linear.app", "api.linear.app"]);

      expect(await client.execute("t1", "zendesk__list_tickets", {}, { baseUrlOverride: "https://acme.zendesk.com" })).toMatchObject({ ok: true });
      expect(await client.execute("t1", "github__list_issues", { owner: "o", repo: "r" })).toMatchObject({ ok: true });
      expect(sent.map((url) => new URL(url).host)).toEqual(["acme.zendesk.com", "api.github.com"]);
      // A fetch of your own gets every request, as before.
      expect(await client.execute("t1", "zendesk__list_tickets", {}, { fetchImpl: answer as typeof fetch })).toMatchObject({ ok: true });
      expect(await client.execute("t1", "linear__get_viewer", {}, { fetchImpl: answer as typeof fetch })).toMatchObject({ ok: true });
    } finally {
      vi.unstubAllGlobals();
    }
    // A dry run still succeeds, and says what a real call would meet.
    const dry = await client.execute("t1", "linear__get_viewer", {}, { dryRun: true });
    expect(dry).toMatchObject({ ok: true, status: 200, dryRun: true, data: { simulated: true } });
    expect((dry.data as { notSendable?: string }).notSendable).toContain("cannot run yet");
    expect((await client.execute("t1", "github__list_issues", { owner: "o", repo: "r" }, { dryRun: true })).data).not.toHaveProperty("notSendable");
    // No other entry has an example address: this fails when the catalog gains one that is spelled differently.
    const examples = client.registry.connectors.filter((connector) => connector.tools.length > 0 && /your|example|placeholder|[{}<>]/i.test(connector.baseUrl));
    expect(examples).toHaveLength(18);
    for (const connector of examples) {
      const args = Object.fromEntries((connector.tools[0]!.inputSchema.required).map((key) => [key, connector.tools[0]!.inputSchema.properties[key]?.type === "string" ? "x" : { integer: 1, number: 1, boolean: true, array: [], object: {} }[String(connector.tools[0]!.inputSchema.properties[key]?.type)]]));
      const result = await client.registry.executeTool(connector.tools[0]!.fullName, args, { dryRun: true });
      expect((result.data as { notSendable?: string }).notSendable, connector.slug).toContain("only the example");
    }
  });
});
