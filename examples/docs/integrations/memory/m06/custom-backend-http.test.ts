// Serve memory over HTTP: a real server on a loopback port answers a remote client that holds its token;
// a body that is not JSON gets 400 and the server keeps answering; a caller without the token, or with a
// wrong one, gets 401 and changes nothing; the handler will not start without a caller check; and the
// client degrades to empty answers when the server cannot be reached.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import {
  Bm25MemoryBackend,
  OmegaRemoteMemoryBackend,
  createMemoryBackendHttpHandler,
  memoryHandlerToFetch
} from "@omega/memory";
import { main, serve } from "./custom-backend-http.ts";

const TOKEN = "example-server-token";

test("a remote client stores and retrieves through the server", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const hits = await main();
  assert.deepEqual(hits.map((hit) => hit.content), ["The staging database restarts at 02:00 UTC."]);
  assert.ok(hits[0]!.breakdown.lexical! > 0, "the BM25 backend on the server scored it");
  assert.equal(log.mock.calls.length, 1);
});

test("a body that is not JSON gets 400, and the server keeps answering", async (t) => {
  const { server, url } = await serve(new Bm25MemoryBackend(), TOKEN);
  t.after(() => server.close());
  const post = (path: string, body: string) =>
    fetch(`${url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body
    });
  const broken = await post("/memory/store", "{not json");
  assert.equal(broken.status, 400);
  assert.deepEqual(await broken.json(), { error: "the request body is not JSON" });
  const stored = await post("/memory/store", JSON.stringify({ item: { content: "Backups run hourly." } }));
  assert.equal(stored.status, 200, "the process survived the bad body");
  const found = await post("/memory/retrieve", JSON.stringify({ query: "backups", k: 3 }));
  assert.deepEqual(((await found.json()) as { content: string }[]).map((hit) => hit.content), ["Backups run hourly."]);
});

test("a caller without the token, or with a wrong one, gets 401 and changes nothing", async (t) => {
  const backend = new Bm25MemoryBackend();
  const { server, url } = await serve(backend, TOKEN);
  t.after(() => server.close());
  const holder = new OmegaRemoteMemoryBackend({ baseUrl: url, token: TOKEN });
  await holder.store({ content: "Deploy freeze starts Monday." });
  for (const headers of [{}, { authorization: "Bearer wrong-token" }, { authorization: TOKEN }]) {
    for (const [path, body] of [
      ["/memory/retrieve", { query: "deploy freeze", k: 5 }],
      ["/memory/forget", { id: "any" }],
      ["/memory/decay", {}],
      ["/memory/nope", {}]
    ] as const) {
      const res = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(res.status, 401, `${path} with ${JSON.stringify(headers)}`);
      assert.deepEqual(await res.json(), { error: "unauthorized" });
    }
  }
  const stats = await backend.stats();
  assert.equal(stats.count, 1, "nothing was forgotten or pruned");
  assert.equal(stats.totalWrites, 1, "nothing was written");
  assert.deepEqual((await holder.retrieve("deploy freeze", 5)).map((hit) => hit.content), ["Deploy freeze starts Monday."]);
});

test("the handler will not start without a caller check", () => {
  assert.throws(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend()), /refusing to start without a caller check/);
});

test("the client is fail-soft: an unreachable server gives empty answers, never a throw", async () => {
  const down = new OmegaRemoteMemoryBackend({
    baseUrl: "http://memory.internal",
    fetch: async () => {
      throw new Error("ECONNREFUSED");
    }
  });
  assert.deepEqual(await down.retrieve("anything", 3), []);
  assert.equal((await down.store({ content: "lost" })).id, "", "store returns a record with an empty id");
  assert.equal(await down.forget("mem_1"), false);

  const refusing = new OmegaRemoteMemoryBackend({
    baseUrl: "http://memory.internal",
    fetch: memoryHandlerToFetch(async () => ({ status: 503, body: { error: "busy" } }), "http://memory.internal")
  });
  assert.deepEqual(await refusing.retrieve("anything", 3), [], "a non-2xx reply is also an empty answer");
});

/** POST a body one byte at a time, so each character of more than one byte arrives in pieces. */
function postInBytes(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sending = request(url, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (piece) => (text += piece)).on("end", () => resolve({ status: response.statusCode ?? 0, text }));
    }).on("error", reject);
    for (const byte of Buffer.from(JSON.stringify(body))) sending.write(Buffer.of(byte));
    sending.end();
  });
}

test("a memory that arrives in pieces is stored with every character", async (t) => {
  const { server, url } = await serve(new Bm25MemoryBackend(), TOKEN);
  t.after(() => server.close());
  const content = "The Zürich office closes at 18:00 (蘇黎世, ज़्यूरिख़ 🏢).";
  assert.equal((await postInBytes(`${url}/memory/store`, { item: { content } }, { authorization: `Bearer ${TOKEN}` })).status, 200);
  const holder = new OmegaRemoteMemoryBackend({ baseUrl: url, token: TOKEN });
  assert.deepEqual((await holder.retrieve("office closes", 3)).map((hit) => hit.content), [content]);
});
