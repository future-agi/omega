// RemoteMemoryBackendOptions, field by field: where requests go (baseUrl, trailing slash dropped),
// the Authorization header (token), which fetch carries them (fetch), and what the client calls
// itself (backendId) as opposed to the server's own stats.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Bm25MemoryBackend,
  OmegaRemoteMemoryBackend,
  createMemoryBackendHttpHandler,
  memoryHandlerToFetch
} from "@omega/memory";
import { main } from "./client.ts";

test("the example stores and retrieves in-process; backendId names the client, stats come from the server", async () => {
  const { backend, hits, stats } = await main();
  assert.equal(backend, "fleet-bm25");
  assert.deepEqual(hits.map((hit) => hit.content), ["Build agents pull images from the internal registry."]);
  assert.equal((stats as { backend: string }).backend, "bm25", "stats() is the server backend's answer");
});

test("baseUrl, token and fetch: every request goes to baseUrl + route, with the bearer token", async () => {
  const handler = memoryHandlerToFetch(
    createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "worker-7" }),
    "http://memory.internal"
  );
  const seen: { url: string; authorization: string | undefined }[] = [];
  const recording: typeof handler = async (url, init) => {
    seen.push({ url, authorization: init?.headers?.["authorization"] });
    return handler(url, init);
  };
  const withToken = new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.internal/", token: "worker-7", fetch: recording });
  await withToken.store({ content: "a" });
  await withToken.retrieve("a", 1);
  assert.equal(((await withToken.stats()) as { backend: string }).backend, "bm25", "the handler accepted the token");
  const without = new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.internal", fetch: recording });
  const refused = (await without.stats()) as unknown as { backend: string };
  assert.equal(refused.backend, "remote", "no token: the handler answered 401 and the client fell back");
  assert.deepEqual(seen, [
    { url: "http://memory.internal/memory/store", authorization: "Bearer worker-7" },
    { url: "http://memory.internal/memory/retrieve", authorization: "Bearer worker-7" },
    { url: "http://memory.internal/memory/stats", authorization: "Bearer worker-7" },
    { url: "http://memory.internal/memory/stats", authorization: undefined }
  ]);
});

test("backendId defaults to remote, and is what the fallback stats report when the server is down", async () => {
  const fail = async () => {
    throw new Error("down");
  };
  assert.equal(new OmegaRemoteMemoryBackend({ baseUrl: "http://x", fetch: fail }).backend, "remote");
  const named = new OmegaRemoteMemoryBackend({ baseUrl: "http://x", fetch: fail, backendId: "fleet-bm25" });
  assert.equal(((await named.stats()) as unknown as { backend: string }).backend, "fleet-bm25");
});
