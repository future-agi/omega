// McpHttpClientOptions against a real Streamable HTTP server on 127.0.0.1: each test checks what
// the server received or how the client failed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startNotesHttpServer } from "../../http-server.ts";
import { main as connect } from "./connect.ts";
import { main as viaFetch } from "./fetch.ts";
import { main as limits } from "./limits.ts";

test("authToken, headers, protocolVersion and clientInfo reach the server; the session id is sent back", async () => {
  const server = await startNotesHttpServer();
  try {
    assert.deepEqual(await connect(server.url, "token-123"), { notes: ["Sent over HTTP."] });
    const [initialize, , call] = server.requests;
    assert.equal(initialize!.headers.authorization, "Bearer token-123");
    assert.equal(initialize!.headers["x-tenant"], "acme");
    assert.equal(initialize!.headers.accept, "application/json, text/event-stream");
    assert.equal(initialize!.body.params!.protocolVersion, "2025-06-18");
    assert.deepEqual(initialize!.body.params!.clientInfo, { name: "billing-agent", version: "2.1.0" });
    assert.equal(initialize!.headers["mcp-session-id"], undefined);
    assert.equal(call!.headers["mcp-session-id"], "session-7f3a", "later requests carry the session id");
  } finally {
    await server.close();
  }
});

test("with no authToken no authorization header is sent", async () => {
  const { McpHttpClient } = await import("@omega/core");
  const server = await startNotesHttpServer();
  try {
    await new McpHttpClient({ url: server.url }).listTools();
    assert.equal(server.requests[0]!.headers.authorization, undefined);
  } finally {
    await server.close();
  }
});

test("requestTimeoutMs, maxResponseBytes and the constructor's range check", async () => {
  const slow = await startNotesHttpServer({ delayMs: 1_000 });
  const big = await startNotesHttpServer({ descriptionChars: 5_000 });
  try {
    assert.deepEqual(await limits(slow.url, big.url), {
      slow: "MCP HTTP request timed out.",
      big: "MCP HTTP response exceeds the 4096-byte limit.",
      invalid: "requestTimeoutMs must be a positive integer no greater than 300000."
    });
  } finally {
    await slow.close();
    await big.close();
  }
});

test("fetch sees every request the client sends, including the handshake", async () => {
  const server = await startNotesHttpServer({ sse: true });
  try {
    assert.deepEqual(await viaFetch(server.url), ["initialize", "notifications/initialized", "tools/list"]);
  } finally {
    await server.close();
  }
});

test("a server that answers an error status fails the request with that status", async () => {
  const { McpHttpClient } = await import("@omega/core");
  const server = await startNotesHttpServer({ requireToken: "token-123" });
  try {
    await assert.rejects(new McpHttpClient({ url: server.url, authToken: "wrong-token" }).listTools(), {
      message: "MCP HTTP request failed with status 401."
    });
    assert.equal((await new McpHttpClient({ url: server.url, authToken: "token-123" }).listTools()).length, 2);
  } finally {
    await server.close();
  }
});
