/**
 * Zero-dependency Streamable HTTP + SSE transport for `@omega/swarm` MCP servers.
 * Supports MCP `2025-03-26` Streamable HTTP (`POST`, `GET` SSE stream, `DELETE` session teardown),
 * constant-time Bearer token auth, Origin DNS-rebinding guard, and request size limits.
 */

import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { JsonRpcResponse, SwarmMcpRequestHandler } from "./stdio.js";

export interface SwarmMcpHttpOptions {
  readonly host?: string;
  readonly port?: number;
  readonly path?: string;
  readonly authToken?: string;
  readonly allowedOrigins?: readonly string[];
  readonly maxRequestBytes?: number;
  readonly protocolVersion?: string;
}

export interface SwarmMcpHttpServer {
  readonly url: string;
  readonly healthUrl: string;
  readonly port: number;
  readonly host: string;
  broadcastEvent(event: string, data: unknown): number;
  close(): Promise<void>;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 0;
const DEFAULT_PATH = "/mcp";
const DEFAULT_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const CORS_ALLOWED_HEADERS =
  "content-type, authorization, accept, mcp-protocol-version, mcp-session-id";
const CORS_ALLOWED_METHODS = "GET, POST, DELETE, OPTIONS";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

const PARSE_ERROR: JsonRpcResponse = {
  jsonrpc: "2.0",
  id: null,
  error: { code: -32700, message: "Parse error" },
};

const EMPTY_BATCH_ERROR: JsonRpcResponse = {
  jsonrpc: "2.0",
  id: null,
  error: { code: -32600, message: "Invalid Request: empty batch" },
};

function ownField<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function normalizeEndpointPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return DEFAULT_PATH;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

type BodyReadResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: number };

async function readBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<BodyReadResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (result: BodyReadResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        req.resume();
        finish({ ok: false, code: 413 });
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") });
    });

    req.on("error", () => {
      finish({ ok: false, code: 400 });
    });
  });
}

function firstHeader(req: IncomingMessage, name: string): string | undefined {
  const value = Object.hasOwn(req.headers, name) ? req.headers[name] : undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    ...extraHeaders,
  });
  res.end(payload);
}

/** Start a Streamable HTTP + SSE MCP server bound to the configured host/port. */
export async function serveSwarmMcpHttp(
  handler: SwarmMcpRequestHandler,
  options: SwarmMcpHttpOptions = {},
): Promise<SwarmMcpHttpServer> {
  const host = ownField(options, "host") ?? DEFAULT_HOST;
  const port = ownField(options, "port") ?? DEFAULT_PORT;
  const endpointPath = normalizeEndpointPath(ownField(options, "path") ?? DEFAULT_PATH);
  const authToken = ownField(options, "authToken");
  const allowedOrigins = ownField(options, "allowedOrigins") ?? [];
  const maxRequestBytes = ownField(options, "maxRequestBytes") ?? DEFAULT_MAX_REQUEST_BYTES;
  const protocolVersion = ownField(options, "protocolVersion") ?? DEFAULT_PROTOCOL_VERSION;

  if (authToken !== undefined && authToken.trim().length === 0) {
    throw new TypeError("authToken must not be empty or whitespace.");
  }
  if (!LOOPBACK_HOSTS.has(host) && authToken === undefined) {
    throw new TypeError(`Non-loopback host "${host}" requires a non-empty authToken.`);
  }
  if (!Number.isInteger(maxRequestBytes) || maxRequestBytes <= 0) {
    throw new TypeError("maxRequestBytes must be a positive integer.");
  }

  const allowedOriginSet = new Set(allowedOrigins);
  const sessions = new Set<string>();
  const sseClients = new Map<string, ServerResponse>();

  const applyCors = (req: IncomingMessage, res: ServerResponse): boolean => {
    const origin = firstHeader(req, "origin");
    if (origin === undefined) return true;
    if (!allowedOriginSet.has(origin)) {
      sendJson(res, 403, { error: "Origin not allowed" });
      return false;
    }
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
    res.setHeader("access-control-allow-methods", CORS_ALLOWED_METHODS);
    res.setHeader("access-control-allow-headers", CORS_ALLOWED_HEADERS);
    res.setHeader("access-control-expose-headers", "mcp-session-id, mcp-protocol-version");
    return true;
  };

  const checkAuth = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (authToken === undefined) return true;
    const header = firstHeader(req, "authorization") ?? "";
    const prefix = "Bearer ";
    if (!header.startsWith(prefix)) {
      sendJson(res, 401, { error: "Unauthorized" }, { "www-authenticate": 'Bearer realm="mcp"' });
      return false;
    }
    const presented = header.slice(prefix.length);
    if (!constantTimeEquals(presented, authToken)) {
      sendJson(res, 401, { error: "Unauthorized" }, { "www-authenticate": 'Bearer realm="mcp"' });
      return false;
    }
    return true;
  };

  const server = createServer((req, res) => {
    void (async () => {
      const requestUrl = new URL(ownField(req, "url") ?? "/", "http://127.0.0.1");
      const pathname = requestUrl.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      if (pathname === "/health" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          transport: "streamable-http",
          protocolVersion,
          activeSessions: sessions.size,
          activeSseStreams: sseClients.size,
        });
        return;
      }

      if (pathname !== endpointPath) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      if (!applyCors(req, res)) return;

      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (!checkAuth(req, res)) return;

      if (method === "DELETE") {
        const sessionId = firstHeader(req, "mcp-session-id");
        if (sessionId !== undefined) {
          sessions.delete(sessionId);
          const stream = sseClients.get(sessionId);
          if (stream !== undefined) {
            sseClients.delete(sessionId);
            stream.end();
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === "GET") {
        const accept = firstHeader(req, "accept") ?? "";
        if (!accept.includes("text/event-stream")) {
          sendJson(res, 406, { error: "Accept header must include text/event-stream" });
          return;
        }
        const sessionId = firstHeader(req, "mcp-session-id") ?? randomUUID();
        sessions.add(sessionId);
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "mcp-session-id": sessionId,
          "mcp-protocol-version": protocolVersion,
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ sessionId, protocolVersion })}\n\n`);
        sseClients.set(sessionId, res);
        req.on("close", () => {
          if (sseClients.get(sessionId) === res) {
            sseClients.delete(sessionId);
          }
        });
        return;
      }

      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" }, { allow: CORS_ALLOWED_METHODS });
        return;
      }

      const body = await readBodyWithLimit(req, maxRequestBytes);
      if (!body.ok) {
        sendJson(res, body.code, {
          error: body.code === 413 ? "Request body too large" : "Invalid request body",
        });
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(body.text);
      } catch {
        sendJson(res, 400, PARSE_ERROR);
        return;
      }

      const incomingSessionId = firstHeader(req, "mcp-session-id");
      const sessionId = incomingSessionId ?? randomUUID();
      sessions.add(sessionId);

      const controller = new AbortController();
      req.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });

      const responseHeaders: Record<string, string> = {
        "mcp-session-id": sessionId,
        "mcp-protocol-version": protocolVersion,
      };

      const accept = firstHeader(req, "accept") ?? "";
      const prefersSse =
        accept.includes("text/event-stream") && !accept.includes("application/json");

      const sendRpcResult = (payload: JsonRpcResponse | readonly JsonRpcResponse[]): void => {
        if (prefersSse) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            ...responseHeaders,
          });
          res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          res.end();
          return;
        }
        sendJson(res, 200, payload, responseHeaders);
      };

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          sendJson(res, 400, EMPTY_BATCH_ERROR, responseHeaders);
          return;
        }
        const replies = (
          await Promise.all(parsed.map((item) => handler.handleMessage(item, controller.signal)))
        ).filter((item): item is JsonRpcResponse => item !== null);
        if (replies.length === 0) {
          res.writeHead(202, responseHeaders);
          res.end();
          return;
        }
        sendRpcResult(replies);
        return;
      }

      const reply = await handler.handleMessage(parsed, controller.signal);
      if (reply === null) {
        res.writeHead(202, responseHeaders);
        res.end();
        return;
      }
      sendRpcResult(reply);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const boundPort = address.port;
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  const baseUrl = `http://${formattedHost}:${boundPort}`;

  return {
    url: `${baseUrl}${endpointPath}`,
    healthUrl: `${baseUrl}/health`,
    port: boundPort,
    host,
    broadcastEvent(event: string, data: unknown): number {
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      let delivered = 0;
      for (const [sessionId, stream] of sseClients) {
        if (stream.writableEnded) {
          sseClients.delete(sessionId);
          continue;
        }
        stream.write(frame);
        delivered += 1;
      }
      return delivered;
    },
    async close(): Promise<void> {
      for (const stream of sseClients.values()) {
        stream.end();
      }
      sseClients.clear();
      sessions.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}
