// The upgrade pair for the memory HTTP handler's caller check: it refuses to start without token,
// tenantTokens or authorize. before.ts is code written for the old default, which answered every caller
// and ignored the token its clients sent; after.ts checks that token. The upgrading page shows the diff.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Bm25MemoryBackend, createMemoryBackendHttpHandler } from "@omega/memory";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

test("before.ts: the handler refuses to start without a caller check", async () => {
  await assert.rejects(before(), /refusing to start without a caller check/);
});

test("after.ts: with the token its clients send, the handler answers them", async () => {
  assert.equal(await after(), 1);
});

test("a local development server can still answer anyone, only with the loud opt-in", async () => {
  const open = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { dangerouslyAllowUnauthenticated: true });
  const reply = await open({ method: "POST", path: "/memory/stats" });
  assert.equal(reply.status, 200);
});

test("a token no caller could match throws when the handler is created; trim each token where you read it", () => {
  for (const token of ["worker-7\n", " worker-7", " "]) {
    assert.throws(
      () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token }),
      /^Error: createMemoryBackendHttpHandler: token must not (start or end with whitespace|be only whitespace)/
    );
    assert.throws(
      () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { tenantTokens: { acme: token } }),
      /^Error: createMemoryBackendHttpHandler: the token of tenant "acme" must not (start or end with whitespace|be only whitespace)/
    );
  }
  assert.throws(
    () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "worker\n7" }),
    /^Error: createMemoryBackendHttpHandler: token must hold only characters an HTTP header can carry/
  );
  assert.equal(typeof createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "worker-7" }), "function");
});
