import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { listActionEpisodes, recordActionEpisode, type LivingTenantBinding } from "../living/action-ledger.js";
import { extractUtilityMetrics } from "../living/outcome-feedback.js";
import { distillProceduralPlaybook, saveProceduralPlaybook } from "../living/skill-distiller.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { createMemoryRouterProxy } from "./memory-router-proxy.js";

const TENANT: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-proxy",
  agentId: "agent-router",
  ownerId: "dev-101"
};

const TENANT_HEADERS: Record<string, string> = {
  "x-omega-org-id": TENANT.orgId!,
  "x-omega-user-id": TENANT.ownerId!,
  "x-omega-agent-id": TENANT.agentId!,
  "x-omega-workspace-id": TENANT.workspaceId!,
  "content-type": "application/json"
};

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()!();
  }
});

async function startUpstreamServer(
  onRequest: (pathname: string, body: Record<string, unknown>, res: http.ServerResponse) => void
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      onRequest(pathname, parsed, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  closers.push(
    () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  );
  return `http://127.0.0.1:${addr.port}`;
}

describe("Memory Router Proxy (Real Local HTTP Loopback Tests)", () => {
  it("fails closed on missing tenant headers, injects Living Brief into /v1/chat/completions & /v1/responses, streams SSE verbatim, preserves upstream errors, and captures redacted async episodes + feedback", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });

    // Seed workspace memory + procedural playbook so injection & feedback can be verified
    await store.put({
      kind: "preference",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "Standing rule: always validate PostgreSQL migrations with --lock-timeout=5s.",
      tags: ["standing-directive"],
      importance: 0.92
    });
    const ep = await recordActionEpisode(store, TENANT, {
      episodeId: "ep-pg-lock",
      goal: "Run safe PostgreSQL migration",
      actions: [{ tool: "shell", argsSummary: "pnpm db:migrate --lock-timeout=5s", status: "ok" }],
      resolution: "Always pass --lock-timeout=5s",
      outcome: "success"
    });
    const pb = distillProceduralPlaybook([ep.episode], { slug: "safe-pg-migration" })!;
    const savedPb = await saveProceduralPlaybook(store, TENANT, pb);

    const capturedUpstreamPayloads: Array<{ pathname: string; body: Record<string, unknown> }> = [];
    const upstreamUrl = await startUpstreamServer((pathname, body, res) => {
      capturedUpstreamPayloads.push({ pathname, body });
      if (body["model"] === "trigger-429") {
        res.statusCode = 429;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { message: "rate_limit_exceeded" } }));
        return;
      }
      if (body["stream"] === true) {
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream");
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Streamed " } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "OK!" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (pathname === "/v1/responses") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: "resp_1", output_text: "Migration plan verified with lock-timeout." }));
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          id: "chatcmpl_1",
          choices: [{ message: { role: "assistant", content: "Use --lock-timeout=5s for PostgreSQL migrations." } }]
        })
      );
    });

    const proxy = createMemoryRouterProxy({ store, upstreamBaseUrl: upstreamUrl });
    const listening = await proxy.listen(0, "127.0.0.1");
    closers.push(() => listening.close());

    // 1. Fail-closed: missing tenant headers rejected with HTTP 400
    const missingResp = await fetch(`${listening.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-omega-org-id": "org-atlas" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] })
    });
    expect(missingResp.status).toBe(400);
    const missingJson = (await missingResp.json()) as { error: { code: string; missingHeaders: string[] } };
    expect(missingJson.error.code).toBe("missing_tenant_headers");
    expect(missingJson.error.missingHeaders).toContain("x-omega-workspace-id");

    // 2. Non-streaming /v1/chat/completions injects Living Brief + redacts user secret asynchronously
    const secretInPrompt = "sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2";
    const chatResp = await fetch(`${listening.url}/v1/chat/completions`, {
      method: "POST",
      headers: TENANT_HEADERS,
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: `How do I run a safe PostgreSQL migration? (token ${secretInPrompt})` }]
      })
    });
    expect(chatResp.status).toBe(200);
    expect(chatResp.headers.get("x-omega-memory-injected")).toBe("true");
    await proxy.drainPendingWrites();

    // Verify system context was prepended cleanly to upstream payload
    const firstUpstream = capturedUpstreamPayloads[0]!;
    const upstreamMessages = firstUpstream.body["messages"] as Array<{ role: string; content: string }>;
    expect(upstreamMessages[0]!.role).toBe("system");
    expect(upstreamMessages[0]!.content).toContain("OMEGA-MEMORY.md");
    expect(upstreamMessages[0]!.content).toContain("--lock-timeout=5s");

    // 3. Streaming SSE /v1/chat/completions passes chunks verbatim!
    const sseResp = await fetch(`${listening.url}/v1/chat/completions`, {
      method: "POST",
      headers: TENANT_HEADERS,
      body: JSON.stringify({
        model: "gpt-4o",
        stream: true,
        messages: [{ role: "user", content: "Confirm streaming works for PostgreSQL migration" }]
      })
    });
    expect(sseResp.status).toBe(200);
    expect(sseResp.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await sseResp.text();
    expect(sseText).toContain("Streamed ");
    expect(sseText).toContain("[DONE]");

    // 4. /v1/responses injects Living Brief into `instructions`
    const responsesResp = await fetch(`${listening.url}/v1/responses`, {
      method: "POST",
      headers: TENANT_HEADERS,
      body: JSON.stringify({
        model: "gpt-4o",
        instructions: "Be concise.",
        input: "Outline PostgreSQL migration safeguards"
      })
    });
    expect(responsesResp.status).toBe(200);
    const responsesUpstream = capturedUpstreamPayloads[capturedUpstreamPayloads.length - 1]!;
    expect(responsesUpstream.pathname).toBe("/v1/responses");
    expect(String(responsesUpstream.body["instructions"])).toContain("OMEGA-MEMORY.md");
    expect(String(responsesUpstream.body["instructions"])).toContain("Be concise.");

    // 5. Upstream 429 error status & body preserved verbatim
    const errResp = await fetch(`${listening.url}/v1/chat/completions`, {
      method: "POST",
      headers: TENANT_HEADERS,
      body: JSON.stringify({ model: "trigger-429", messages: [{ role: "user", content: "ping" }] })
    });
    expect(errResp.status).toBe(429);
    const errJson = (await errResp.json()) as { error: { message: string } };
    expect(errJson.error.message).toBe("rate_limit_exceeded");

    await proxy.drainPendingWrites();

    // 6. Verify async episodes captured cleanly with ZERO secret leakage & playbook recall metrics updated!
    const episodes = await listActionEpisodes(store, TENANT);
    expect(episodes.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(episodes)).not.toContain(secretInPrompt);

    const allStored = await store.list(undefined, {
      identity: { orgId: TENANT.orgId!, workspaceId: TENANT.workspaceId! }
    });
    expect(JSON.stringify(allStored)).not.toContain(secretInPrompt);
    const updatedPb = allStored.find((r) => r.id === savedPb.record.id)!;
    expect(extractUtilityMetrics(updatedPb).recalledCount).toBeGreaterThanOrEqual(1);
  });
});
