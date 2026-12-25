import { describe, expect, it } from "vitest";
import type { LivingTenantBinding } from "../living/action-ledger.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { OMEGA_MCP_TOOLS, OmegaMemoryMcpServer } from "./memory-mcp-server.js";

const TENANT: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-mcp",
  agentId: "agent-ide",
  ownerId: "dev-101"
};

function parseToolText(response: { readonly result?: unknown }): Record<string, unknown> {
  const res = response.result as { content: Array<{ text: string }>; isError: boolean };
  expect(res.isError).toBe(false);
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
}

describe("OmegaMemoryMcpServer (JSON-RPC 2.0, All 9 Governed Tools)", () => {
  it("completes initialize + tools/list (9 tools) + exercises all 9 tools end-to-end with strict tenancy and 0 secret leaks", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const mcp = new OmegaMemoryMcpServer({
      store,
      strictTenancy: true,
      now: () => "2026-12-04T01:00:00.000Z"
    });

    // 1. initialize
    const init = await mcp.handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(init?.error).toBeUndefined();
    expect((init?.result as Record<string, unknown>)["protocolVersion"]).toBe("2024-11-05");

    // 2. tools/list -> verifies all 9 governed tools!
    const list = await mcp.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = ((list?.result as { tools: typeof OMEGA_MCP_TOOLS }).tools).map((t) => t.name);
    expect(tools).toEqual([
      "omega_remember",
      "omega_recall",
      "omega_profile",
      "omega_record_episode",
      "omega_distill_skill",
      "omega_dream",
      "omega_forget",
      "omega_compiled_page",
      "omega_doctor"
    ]);

    // 3. Fail-closed tenancy: tool call without tenant returns isError: true
    const noTenant = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "omega_remember", arguments: { content: "should fail without tenant" } }
    });
    expect((noTenant?.result as { isError: boolean }).isError).toBe(true);

    // 4. omega_remember (with secret that MUST be redacted!)
    const fakeSecret = "sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2";
    const remembered = parseToolText(
      (await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "omega_remember",
          arguments: {
            content: `AtlasAPI connects to [[CobaltDB]] using key ${fakeSecret}.`,
            kind: "semantic",
            tags: ["architecture"],
            tenant: TENANT
          }
        }
      }))!
    );
    expect(remembered["redactedFindingCount"]).toBeGreaterThanOrEqual(1);
    expect(String(remembered["content"])).not.toContain(fakeSecret);
    const rememberedId = String(remembered["id"]);

    // 5. omega_recall
    const recalled = parseToolText(
      (await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "omega_recall",
          arguments: { query: "AtlasAPI CobaltDB", tenant: TENANT }
        }
      }))!
    );
    expect(Number(recalled["count"])).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(recalled)).not.toContain(fakeSecret);

    // 6. omega_record_episode
    const epRes = parseToolText(
      (await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "omega_record_episode",
          arguments: {
            goal: "Verify AtlasAPI health after restart",
            actions: [
              { tool: "shell", argsSummary: "systemctl restart atlas-api", status: "ok" },
              { tool: "curl", argsSummary: "curl -f http://localhost:8080/health", status: "ok" }
            ],
            resolution: "Restart service then poll /health",
            outcome: "success",
            tenant: TENANT
          }
        }
      }))!
    );
    expect(epRes["episodeId"]).toBeTruthy();

    // 7. omega_distill_skill
    const skillRes = parseToolText(
      (await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "omega_distill_skill",
          arguments: { slug: "verify-atlas-api-health", tenant: TENANT }
        }
      }))!
    );
    expect(String(skillRes["skillMarkdown"])).toContain("name: verify-atlas-api-health");
    expect(String(skillRes["skillMarkdown"])).toContain("## Verified Steps");

    // 8. omega_dream (composes real reconcileMemory + runDreamCycle)
    const dreamRes = parseToolText(
      (await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "omega_dream", arguments: { tenant: TENANT } }
      }))!
    );
    expect(dreamRes["dreamId"]).toBeTruthy();
    expect(String(dreamRes["briefMarkdown"])).toContain("# OMEGA-MEMORY.md");

    // 9. omega_profile
    const profileRes = parseToolText(
      (await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "omega_profile", arguments: { maxTokens: 400, tenant: TENANT } }
      }))!
    );
    expect((profileRes["brief"] as { estimatedTokens: number }).estimatedTokens).toBeLessThanOrEqual(400);

    // 10. omega_compiled_page (GBrain-style Compiled Truth + Timeline)
    const pageRes = parseToolText(
      (await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "omega_compiled_page", arguments: { entity: "AtlasAPI", tenant: TENANT } }
      }))!
    );
    expect(String(pageRes["markdown"])).toContain("## Compiled Truth");
    expect(String(pageRes["markdown"])).toContain("## Timeline");

    // 11. omega_doctor (detects broken [[CobaltDB]] wikilink & auto-fixes it!)
    const doctorRes = parseToolText(
      (await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "omega_doctor", arguments: { autoFix: true, tenant: TENANT } }
      }))!
    );
    expect(Array.isArray(doctorRes["remediated"])).toBe(true);
    expect((doctorRes["remediated"] as unknown[]).length).toBeGreaterThanOrEqual(1);

    // 12. omega_forget (the record and its history)
    const forgetRes = parseToolText(
      (await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "omega_forget", arguments: { recordId: rememberedId, tenant: TENANT } }
      }))!
    );
    expect(forgetRes["erased"]).toBe(true);
    expect(forgetRes).toMatchObject({ verified: true, cryptographicErasure: false });
  });
});
