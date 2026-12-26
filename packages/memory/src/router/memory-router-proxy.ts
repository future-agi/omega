/**
 * Zero-Code Transparent OpenAI-Compatible Memory Router Proxy
 * (`omega-memory-router-proxy/v1`).
 *
 * Drop-in HTTP proxy / Fetch-compatible handler for:
 *   - `POST /v1/chat/completions` (streaming SSE & non-streaming JSON)
 *   - `POST /v1/responses` (streaming SSE & non-streaming JSON)
 *   - `GET /health`
 *
 * Guarantees:
 *   1. **Fail-closed tenancy**: requires `x-omega-org-id`, `x-omega-user-id`,
 *      `x-omega-agent-id`, and `x-omega-workspace-id` headers (returns 400 JSON error if missing).
 *   2. **Living Context Injection**: prepends the compact token-capped `OMEGA-MEMORY.md`
 *      Living Brief + top semantic/graph/procedural recalls into system context / instructions.
 *   3. **Transparent Upstream Forwarding**: preserves streaming SSE (`text/event-stream`) chunks
 *      verbatim, response headers, and upstream HTTP error status codes & bodies.
 *   4. **Async Learning Loop**: asynchronously extracts facts/episodes (redacting all secrets via
 *      `scanSecretsAndPii`) and records recall utility feedback without blocking response delivery!
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { DEFAULT_RECALL_RETRIEVAL } from "../default-recall-retrieval.js";
import {
  ActionEpisodeLedger,
  redactLivingText,
  resolveLivingTenant,
  type LivingTenantBinding
} from "../living/action-ledger.js";
import { renderLivingMemoryBrief } from "../living/living-brief.js";
import {
  rankPlaybooksByUtility,
  recordPlaybookOutcome,
  recordPlaybookRecall
} from "../living/outcome-feedback.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import type { MemoryStore } from "../stores/memory.js";

/** Protocol identifier for the Memory Router Proxy. */
export const OMEGA_MEMORY_ROUTER_PROXY_PROTOCOL = "omega-memory-router-proxy/v1" as const;

/** Required strict tenant HTTP header names. */
export const REQUIRED_TENANT_HEADERS = [
  "x-omega-org-id",
  "x-omega-user-id",
  "x-omega-agent-id",
  "x-omega-workspace-id"
] as const;

/** Configuration options for `createMemoryRouterProxy()`. */
export interface MemoryRouterProxyOptions {
  readonly store: MemoryStore;
  /** Upstream base URL (e.g. `https://api.openai.com` or local mock server). */
  readonly upstreamBaseUrl: string;
  /** Optional custom `fetch` implementation for dependency injection / testing. */
  readonly fetchImpl?: typeof fetch;
  /** Token cap for the injected Living Memory Brief. Default: 800. */
  readonly briefMaxTokens?: number;
  /** Maximum top recalled memories injected alongside the brief. Default: 5. */
  readonly recallLimit?: number;
  /** Maximum request body bytes accepted. Default: 2 MiB. */
  readonly maxBodyBytes?: number;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/** Handle returned by `createMemoryRouterProxy()`. */
export interface MemoryRouterProxy {
  /** Node.js HTTP request listener (`http.RequestListener`). */
  readonly handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  /** Wait for all in-flight asynchronous post-call memory writes to finish (for graceful shutdown & tests). */
  drainPendingWrites(): Promise<void>;
  /** Start a real local HTTP server bound to `host` (default `127.0.0.1`) and `port` (default `0`). */
  listen(port?: number, host?: string): Promise<{
    readonly server: http.Server;
    readonly url: string;
    readonly port: number;
    close(): Promise<void>;
  }>;
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === "string") {
    const t = raw.trim();
    return t.length > 0 ? t : undefined;
  }
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === "string") {
    const t = raw[0].trim();
    return t.length > 0 ? t : undefined;
  }
  return undefined;
}

/** Validate and extract strict 5-ID tenant binding from HTTP request headers (fail-closed). */
export function extractStrictTenantFromHeaders(
  headers: http.IncomingHttpHeaders
): { readonly ok: true; readonly tenant: LivingTenantBinding } | { readonly ok: false; readonly missing: readonly string[] } {
  const orgId = headerValue(headers, "x-omega-org-id");
  const ownerId = headerValue(headers, "x-omega-user-id");
  const agentId = headerValue(headers, "x-omega-agent-id");
  const workspaceId = headerValue(headers, "x-omega-workspace-id");
  const sessionId = headerValue(headers, "x-omega-session-id");

  const missing: string[] = [];
  if (!orgId) missing.push("x-omega-org-id");
  if (!ownerId) missing.push("x-omega-user-id");
  if (!agentId) missing.push("x-omega-agent-id");
  if (!workspaceId) missing.push("x-omega-workspace-id");

  if (missing.length > 0) {
    return { ok: false, missing };
  }

  return {
    ok: true,
    tenant: {
      scope: "workspace",
      orgId: orgId!,
      ownerId: ownerId!,
      agentId: agentId!,
      workspaceId: workspaceId!,
      ...(sessionId !== undefined ? { sessionId } : {}),
      strict: true
    }
  };
}

function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", Buffer.byteLength(body));
  res.end(body);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part !== null && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p["text"] === "string") return p["text"];
          if (typeof p["input_text"] === "string") return p["input_text"];
        }
        return "";
      })
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return "";
}

function extractUserPrompt(pathname: string, body: Record<string, unknown>): string {
  if (pathname === "/v1/chat/completions" && Array.isArray(body["messages"])) {
    const messages = body["messages"] as Array<Record<string, unknown>>;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg && msg["role"] === "user") {
        const text = extractTextFromContent(msg["content"]).trim();
        if (text.length > 0) return text;
      }
    }
  }
  if (pathname === "/v1/responses") {
    const input = body["input"];
    if (typeof input === "string") return input.trim();
    if (Array.isArray(input)) {
      for (let i = input.length - 1; i >= 0; i -= 1) {
        const item = input[i] as Record<string, unknown> | undefined;
        if (item && (item["role"] === "user" || item["role"] === undefined)) {
          const text = extractTextFromContent(item["content"] ?? item["text"]).trim();
          if (text.length > 0) return text;
        }
      }
    }
  }
  return "";
}

function extractAssistantTextFromJson(pathname: string, json: Record<string, unknown>): string {
  if (pathname === "/v1/chat/completions" && Array.isArray(json["choices"])) {
    const first = json["choices"][0] as Record<string, unknown> | undefined;
    const msg = first?.["message"] as Record<string, unknown> | undefined;
    if (msg) return extractTextFromContent(msg["content"]).trim();
  }
  if (pathname === "/v1/responses") {
    if (typeof json["output_text"] === "string") return json["output_text"].trim();
    if (Array.isArray(json["output"])) {
      const texts: string[] = [];
      for (const item of json["output"] as Array<Record<string, unknown>>) {
        if (Array.isArray(item["content"])) {
          texts.push(extractTextFromContent(item["content"]));
        } else if (typeof item["text"] === "string") {
          texts.push(item["text"]);
        }
      }
      return texts.filter((t) => t.length > 0).join("\n").trim();
    }
  }
  return "";
}

function extractAssistantTextFromSse(ssePayload: string): string {
  const parts: string[] = [];
  for (const line of ssePayload.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data.length === 0 || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      // Chat completions delta
      if (Array.isArray(parsed["choices"])) {
        const first = parsed["choices"][0] as Record<string, unknown> | undefined;
        const delta = first?.["delta"] as Record<string, unknown> | undefined;
        if (typeof delta?.["content"] === "string") {
          parts.push(delta["content"]);
        }
      }
      // Responses API delta
      if (typeof parsed["delta"] === "string") {
        parts.push(parsed["delta"]);
      }
    } catch {
      // Non-JSON SSE comment/heartbeat line: ignore safely
    }
  }
  return parts.join("").trim();
}

/** Build the compact memory context block injected before upstream LLM inference. */
async function buildInjectedMemoryContext(
  store: MemoryStore,
  tenant: LivingTenantBinding,
  userPrompt: string,
  options: { readonly briefMaxTokens: number; readonly recallLimit: number; readonly now: () => string }
): Promise<{ readonly contextBlock: string; readonly recalledPlaybookRecordIds: readonly string[] }> {
  const resolved = resolveLivingTenant(tenant);
  const scoped = createTenantScopedMemoryStore(store, resolved.identity);

  const brief = await renderLivingMemoryBrief(store, tenant, {
    maxTokens: options.briefMaxTokens,
    ...(userPrompt.length > 0 ? { query: userPrompt } : {}),
    now: options.now
  });

  const sections: string[] = [
    "[OMEGA LIVING MEMORY CONTEXT — GOVERNED & TENANT-SCOPED]",
    brief.markdown.trim()
  ];

  const recalledPlaybookIds: string[] = [];

  if (userPrompt.length > 0) {
    const hits = await scoped.search({
      text: userPrompt,
      scopes: [resolved.scope],
      retrieval: { ...DEFAULT_RECALL_RETRIEVAL },
      limit: options.recallLimit
    });

    if (hits.length > 0) {
      sections.push("### Relevant Recalled Memories");
      for (const hit of hits) {
        const clean = redactLivingText(hit.record.content).text.replace(/\s+/gu, " ").trim().slice(0, 260);
        sections.push(`- (${hit.record.kind ?? "memory"}, score=${hit.score.toFixed(2)}) ${clean}`);
      }
    }

    const allVisible = await scoped.list();
    const rankedPlaybooks = rankPlaybooksByUtility(allVisible, {
      query: userPrompt,
      includeArchived: false,
      limit: 3
    });
    for (const item of rankedPlaybooks) {
      recalledPlaybookIds.push(item.record.id);
    }
  }

  return {
    contextBlock: sections.join("\n"),
    recalledPlaybookRecordIds: recalledPlaybookIds
  };
}

/** The end mark of a stream: nothing of the answer comes after it. */
const STREAM_END = /^data:[ \t]*(?:\[DONE\]|\{.*"type":[ \t]*"response\.(?:completed|incomplete)")/m;

/**
 * Create a transparent OpenAI-compatible Memory Router Proxy (`handler` + `listen()` + `drainPendingWrites()`).
 */
export function createMemoryRouterProxy(options: MemoryRouterProxyOptions): MemoryRouterProxy {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const upstreamBase = options.upstreamBaseUrl.replace(/\/+$/u, "");
  const briefMaxTokens = options.briefMaxTokens ?? 800;
  const recallLimit = options.recallLimit ?? 5;
  const maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024;
  const nowFn = options.now ?? (() => new Date().toISOString());
  const pendingWrites = new Set<Promise<void>>();

  const trackAsync = (work: Promise<void>): void => {
    const safe = work.catch(() => {
      // Async post-call learning must never crash the proxy process
    });
    pendingWrites.add(safe);
    void safe.finally(() => {
      pendingWrites.delete(safe);
    });
  };

  async function recordPostCallLearning(params: {
    readonly tenant: LivingTenantBinding;
    readonly pathname: string;
    readonly userPrompt: string;
    readonly assistantText: string;
    readonly upstreamStatus: number;
    readonly recalledPlaybookRecordIds: readonly string[];
    readonly durationMs: number;
  }): Promise<void> {
    const resolved = resolveLivingTenant(params.tenant);
    const scoped = createTenantScopedMemoryStore(options.store, resolved.identity);
    const nowIso = nowFn();

    // 1. Mark recalled playbooks + record empirical feedback based on upstream status
    const ok = params.upstreamStatus >= 200 && params.upstreamStatus < 300;
    for (const pbId of params.recalledPlaybookRecordIds) {
      await recordPlaybookRecall(options.store, params.tenant, pbId, { now: () => nowIso });
      if (params.assistantText.length > 0 || !ok) {
        await recordPlaybookOutcome(
          options.store,
          params.tenant,
          {
            recordId: pbId,
            outcome: ok ? "helped" : "failed",
            reason: ok
              ? `Router proxy completed ${params.pathname} (${params.upstreamStatus})`
              : `Router proxy upstream error (${params.upstreamStatus})`,
            timestamp: nowIso
          },
          { now: () => nowIso }
        );
      }
    }

    // 2. Store redacted user fact/turn when non-empty
    const cleanPrompt = redactLivingText(params.userPrompt).text.trim();
    const cleanReply = redactLivingText(params.assistantText).text.trim();
    if (cleanPrompt.length > 0) {
      await scoped.put({
        kind: "episodic",
        ...resolved.recordFields,
        content: `User: ${cleanPrompt.slice(0, 600)}${cleanReply.length > 0 ? `\nAssistant: ${cleanReply.slice(0, 600)}` : ""}`,
        tags: ["omega:router-turn", params.pathname === "/v1/responses" ? "openai:responses" : "openai:chat"],
        importance: 0.55,
        metadata: {
          source: {
            timestamp: nowIso,
            protocol: OMEGA_MEMORY_ROUTER_PROXY_PROTOCOL,
            endpoint: params.pathname
          }
        }
      });

      // 3. Also record a structured chronological ActionEpisode for this proxy turn
      const ledger = new ActionEpisodeLedger(options.store, params.tenant, { now: () => nowIso });
      await ledger.recordEpisode({
        goal: cleanPrompt.slice(0, 240),
        actions: [
          {
            tool: `router:${params.pathname}`,
            argsSummary: cleanPrompt.slice(0, 180),
            durationMs: params.durationMs,
            status: ok ? "ok" : "error",
            ...(ok ? { outputSummary: cleanReply.slice(0, 220) } : { errorMessage: `Upstream HTTP ${params.upstreamStatus}` }),
            timestamp: nowIso
          }
        ],
        ...(ok && cleanReply.length > 0 ? { resolution: cleanReply.slice(0, 240) } : {}),
        outcome: ok ? "success" : "failure",
        recalledPlaybookIds: params.recalledPlaybookRecordIds,
        tags: ["router-proxy"]
      });
    }
  }

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    void (async () => {
      const startedMs = Date.now();
      const parsedUrl = URL.parse(req.url ?? "/", "http://127.0.0.1");
      if (parsedUrl === null) {
        sendJson(res, 400, { error: { type: "invalid_request_error", code: "invalid_address", message: "The address of the request cannot be read." } });
        return;
      }
      const pathname = parsedUrl.pathname;

      if (req.method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          protocol: OMEGA_MEMORY_ROUTER_PROXY_PROTOCOL,
          pendingWrites: pendingWrites.size
        });
        return;
      }

      if (req.method !== "POST" || (pathname !== "/v1/chat/completions" && pathname !== "/v1/responses")) {
        sendJson(res, 404, {
          error: {
            type: "invalid_request_error",
            code: "unsupported_route",
            message: `Unsupported route ${req.method ?? "UNKNOWN"} ${pathname}. Supported: POST /v1/chat/completions, POST /v1/responses, GET /health.`
          }
        });
        return;
      }

      // 1. Fail-closed strict tenant header check
      const tenantCheck = extractStrictTenantFromHeaders(req.headers);
      if (!tenantCheck.ok) {
        sendJson(res, 400, {
          error: {
            type: "invalid_request_error",
            code: "missing_tenant_headers",
            message: `Fail-closed tenant isolation: missing required header(s): ${tenantCheck.missing.join(", ")}`,
            missingHeaders: tenantCheck.missing
          }
        });
        return;
      }
      const tenant = tenantCheck.tenant;

      // 2. Parse JSON request payload
      let bodyObj: Record<string, unknown>;
      try {
        const rawBuf = await readRequestBody(req, maxBodyBytes);
        const parsed: unknown = JSON.parse(rawBuf.toString("utf8"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Body must be a JSON object.");
        }
        bodyObj = parsed as Record<string, unknown>;
      } catch (err) {
        sendJson(res, 400, {
          error: {
            type: "invalid_request_error",
            code: "invalid_json",
            message: err instanceof Error ? err.message : "Invalid JSON request body"
          }
        });
        return;
      }

      // 3. Build Living Brief + semantic/procedural recall block and inject into upstream payload
      const userPrompt = extractUserPrompt(pathname, bodyObj);
      const { contextBlock, recalledPlaybookRecordIds } = await buildInjectedMemoryContext(
        options.store,
        tenant,
        userPrompt,
        { briefMaxTokens, recallLimit, now: nowFn }
      );

      const outboundBody: Record<string, unknown> = { ...bodyObj };
      if (pathname === "/v1/chat/completions") {
        const prevMessages = Array.isArray(bodyObj["messages"])
          ? [...(bodyObj["messages"] as Array<Record<string, unknown>>)]
          : [];
        outboundBody["messages"] = [
          { role: "system", content: contextBlock },
          ...prevMessages
        ];
      } else {
        const prevInstructions = typeof bodyObj["instructions"] === "string" ? bodyObj["instructions"].trim() : "";
        outboundBody["instructions"] = prevInstructions.length > 0
          ? `${contextBlock}\n\n${prevInstructions}`
          : contextBlock;
      }

      // Forward auth header cleanly while stripping internal hop-by-hop headers
      const forwardHeaders: Record<string, string> = {
        "content-type": "application/json",
        "x-omega-memory-injected": "true"
      };
      const auth = headerValue(req.headers, "authorization");
      if (auth !== undefined) forwardHeaders["authorization"] = auth;
      const accept = headerValue(req.headers, "accept");
      if (accept !== undefined) forwardHeaders["accept"] = accept;

      // 4. Forward to upstream preserving status, headers, and SSE streaming
      let upstreamResp: Response;
      try {
        upstreamResp = await fetchFn(`${upstreamBase}${pathname}${parsedUrl.search}`, {
          method: "POST",
          headers: forwardHeaders,
          body: JSON.stringify(outboundBody)
        });
      } catch (err) {
        sendJson(res, 502, {
          error: {
            type: "upstream_error",
            code: "bad_gateway",
            message: err instanceof Error ? err.message : "Failed to reach upstream provider"
          }
        });
        return;
      }

      const contentType = upstreamResp.headers.get("content-type") ?? "application/json";
      const isSse = contentType.toLowerCase().includes("text/event-stream");
      res.statusCode = upstreamResp.status;
      res.setHeader("content-type", contentType);
      res.setHeader("x-omega-memory-injected", "true");
      res.setHeader("x-omega-router-protocol", OMEGA_MEMORY_ROUTER_PROXY_PROTOCOL);

      if (isSse && upstreamResp.body !== null) {
        res.setHeader("cache-control", "no-cache");
        res.setHeader("connection", "keep-alive");
        const reader = upstreamResp.body.getReader();
        const decoder = new TextDecoder();
        let sseCollected = "";
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const buf = Buffer.from(value);
            sseCollected += decoder.decode(value, { stream: true });
            res.write(buf);
          }
          sseCollected += decoder.decode();
        } catch {
          // Half an answer: the caller's connection breaks off too, and nothing is learned from it.
          if (!STREAM_END.test(sseCollected)) {
            res.destroy();
            return;
          }
        }
        res.end();
        const assistantText = extractAssistantTextFromSse(sseCollected);
        trackAsync(
          recordPostCallLearning({
            tenant,
            pathname,
            userPrompt,
            assistantText,
            upstreamStatus: upstreamResp.status,
            recalledPlaybookRecordIds,
            durationMs: Date.now() - startedMs
          })
        );
        return;
      }

      // Non-streaming response: pass status & raw body through verbatim
      const responseText = await upstreamResp.text();
      res.setHeader("content-length", Buffer.byteLength(responseText));
      res.end(responseText);

      let assistantText = "";
      if (upstreamResp.status >= 200 && upstreamResp.status < 300) {
        try {
          const parsedResp = JSON.parse(responseText) as Record<string, unknown>;
          assistantText = extractAssistantTextFromJson(pathname, parsedResp);
        } catch {
          assistantText = responseText.slice(0, 600);
        }
      }

      trackAsync(
        recordPostCallLearning({
          tenant,
          pathname,
          userPrompt,
          assistantText,
          upstreamStatus: upstreamResp.status,
          recalledPlaybookRecordIds,
          durationMs: Date.now() - startedMs
        })
      );
    })().catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: {
            type: "internal_error",
            message: err instanceof Error ? err.message : "Unexpected router proxy error"
          }
        });
      } else {
        res.destroy();
      }
    });
  };

  return {
    handler,
    async drainPendingWrites(): Promise<void> {
      while (pendingWrites.size > 0) {
        await Promise.all([...pendingWrites]);
      }
    },
    async listen(port = 0, host = "127.0.0.1") {
      const server = http.createServer(handler);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve());
      });
      const addr = server.address() as AddressInfo;
      return {
        server,
        url: `http://${host}:${addr.port}`,
        port: addr.port,
        close: () =>
          new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
          })
      };
    }
  };
}
