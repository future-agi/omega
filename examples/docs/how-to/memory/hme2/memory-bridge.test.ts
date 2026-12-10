// The bridge's effects, over real HTTP on loopback: tenant ids come from the token and never from
// the body, members of one org share its org memory (through the bridge and in their agent runs), a
// caller deletes only what it wrote, and malformed or unauthenticated requests are refused before
// they reach the store.
import assert from "node:assert/strict";
import { request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import { agent, runAgent } from "@omega/core";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory";
import { replyExchange, withReplay } from "@omega/core/testing";
import { call } from "./memory-bridge-check.ts";
import { DEMO_CALLERS, bearerTokens, createMemoryServer, main, readJson, scopeFor } from "./memory-bridge.ts";

const MODEL = "openai:gpt-4o-mini";
const RULE = "Acme refunds purchases within 30 days.";

async function listen(store: MemoryStore): Promise<{ server: Server; base: string }> {
  const server = createMemoryServer(store, bearerTokens(DEMO_CALLERS));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function close(server: Server) {
  server.close();
  server.closeAllConnections();
}

const request = (authorization?: string) =>
  ({ headers: authorization === undefined ? {} : { authorization } }) as IncomingMessage;

test("step 1: only a known bearer token names a caller", () => {
  const authenticate = bearerTokens(DEMO_CALLERS);
  assert.deepEqual(authenticate(request("Bearer alice-token")), { ownerId: "alice", orgId: "acme" });
  assert.deepEqual(authenticate(request("Bearer bob-token")), { ownerId: "bob", orgId: "acme" });
  assert.equal(authenticate(request("Bearer forged-token")), undefined);
  assert.equal(authenticate(request("Bearer constructor")), undefined);
  assert.equal(authenticate(request("alice-token")), undefined);
  assert.equal(authenticate(request()), undefined);
});

test("step 2: every scope carries the caller's org and its required scope id", () => {
  const alice = { ownerId: "alice", orgId: "acme" };
  assert.deepEqual(scopeFor("user", alice), { scope: "user", ids: { orgId: "acme", ownerId: "alice" } });
  assert.deepEqual(scopeFor("org", alice), { scope: "org", ids: { orgId: "acme" } });
  const everywhere = { ownerId: "a", orgId: "o", workspaceId: "w" };
  assert.deepEqual(scopeFor("workspace", everywhere), { scope: "workspace", ids: { orgId: "o", workspaceId: "w" } });
  assert.throws(() => scopeFor("workspace", alice), { status: 400, message: 'scope "workspace" needs the caller\'s workspaceId' });
  for (const scope of ["global", "session", "agent", undefined, { scope: "user" }]) {
    assert.throws(() => scopeFor(scope, alice), { status: 400, message: "scope must be user, org or workspace" });
  }
});

test("tenant ids in the body are ignored: the record belongs to the token's caller", async () => {
  const store = new InMemoryMemoryStore();
  const { server, base } = await listen(store);
  try {
    const put = await call(base, "alice-token", "POST", "/memory/put", {
      scope: "user",
      content: "Alice's travel budget is 2000 EUR.",
      ownerId: "dan",
      orgId: "globex"
    });
    assert.equal(put.status, 200);
    const [record] = await store.list();
    assert.equal(record?.id, put.body.id);
    // The record carries its org, scope id and writer from the credential, nothing from the body.
    assert.equal(record?.ownerId, "alice");
    assert.equal(record?.orgId, "acme");
    assert.deepEqual(record?.metadata, { writtenBy: "alice" });
    // Dan cannot reach it by naming alice in the body either.
    const search = await call(base, "dan-token", "POST", "/memory/search", {
      query: "travel budget",
      scope: "user",
      ownerId: "alice"
    });
    assert.deepEqual(search.body, { results: [] });
    const own = await call(base, "alice-token", "POST", "/memory/search", {
      query: "travel budget",
      scope: "user"
    });
    const results = own.body.results as { id: string; content: string; score: number }[];
    assert.deepEqual(results.map((r) => [r.id, r.content]), [[put.body.id, "Alice's travel budget is 2000 EUR."]]);
    assert.ok((results[0]?.score ?? 0) > 0);
  } finally {
    close(server);
  }
});

test("members of one org share its org memory: search and list agree, and only the writer deletes", async () => {
  const store = new InMemoryMemoryStore();
  const { server, base } = await listen(store);
  try {
    const rule = RULE;
    const put = await call(base, "alice-token", "POST", "/memory/put", { scope: "org", content: rule });
    const [record] = await store.list();
    // An org record names no owner; its writer is kept in metadata.
    assert.deepEqual([record?.scope, record?.orgId, record?.ownerId], ["org", "acme", undefined]);
    assert.deepEqual(record?.metadata, { writtenBy: "alice" });
    const search = await call(base, "bob-token", "POST", "/memory/search", { query: "refunds", scope: "org" });
    const found = search.body.results as { id: string; content: string }[];
    assert.deepEqual(found.map((r) => [r.id, r.content]), [[put.body.id, rule]]);
    const list = await call(base, "bob-token", "GET", "/memory/list?scope=org");
    assert.deepEqual(list.body, { records: [{ id: put.body.id, scope: "org", content: rule }] });
    // The query an agent run for bob makes carries his ownerId too. The rule names no owner, so the
    // store's owner check lets it through.
    const asAgentRun = await store.search({ text: "refunds", scopes: ["org"], orgId: "acme", ownerId: "bob" });
    assert.deepEqual(asAgentRun.map((hit) => hit.record.id), [put.body.id]);
    // Another org sees nothing, and a member who did not write the rule cannot delete it.
    const dan = await call(base, "dan-token", "POST", "/memory/search", { query: "refunds", scope: "org" });
    assert.deepEqual(dan.body, { results: [] });
    assert.deepEqual(await call(base, "bob-token", "DELETE", `/memory/${String(put.body.id)}`), {
      status: 404,
      body: { error: "no such memory for this caller" }
    });
    assert.equal((await store.list()).length, 1);
    // The writer can delete it: the check reads metadata.writtenBy when the record has no ownerId.
    assert.deepEqual(await call(base, "alice-token", "DELETE", `/memory/${String(put.body.id)}`), {
      status: 200,
      body: { deleted: true }
    });
    assert.equal((await store.list()).length, 0);
  } finally {
    close(server);
  }
});

test("an agent run for any member of the org recalls a rule written through the bridge", async () => {
  const store = new InMemoryMemoryStore();
  const { server, base } = await listen(store);
  try {
    await call(base, "alice-token", "POST", "/memory/put", { scope: "org", content: RULE });
  } finally {
    close(server); // every HTTP call is done before the replay replaces fetch
  }
  const support = agent({
    name: "Support",
    instructions: "Answer from the memory context. Reply in one sentence.",
    model: MODEL,
    memory: { enabled: true, scopes: ["org"] }
  });
  const ask = (run: { userId: string; orgId: string }) =>
    runAgent(support, "How long do refunds take?", { memory: store, run });
  const exchanges = [
    replyExchange(MODEL, { id: "01", text: "Refunds are accepted within 30 days." }),
    replyExchange(MODEL, { id: "02", text: "I have nothing noted about refunds." })
  ];
  const { result, requests } = await withReplay({ exchanges }, async () => [
    await ask({ userId: "bob", orgId: "acme" }),
    await ask({ userId: "dan", orgId: "globex" })
  ]);
  const [bob, dan] = result;
  assert.deepEqual(bob?.memoriesRecalled?.map((record) => record.content), [RULE]);
  assert.match(requests[0]!.view.system, /Acme refunds purchases within 30 days\./);
  assert.deepEqual(dan?.memoriesRecalled ?? [], []);
  assert.doesNotMatch(requests[1]!.view.system, /Acme/);
});

test("malformed requests are refused before the store is touched", async () => {
  const store = new InMemoryMemoryStore();
  const { server, base } = await listen(store);
  try {
    const big = JSON.stringify({ scope: "user", content: "x".repeat(70 * 1024) });
    assert.deepEqual(await call(base, "alice-token", "POST", "/memory/put", big), {
      status: 413,
      body: { error: "the body is over 64 KiB" }
    });
    assert.deepEqual(await call(base, "alice-token", "POST", "/memory/put", "{not json"), {
      status: 400,
      body: { error: "the body is not a JSON object" }
    });
    assert.deepEqual(await call(base, "alice-token", "POST", "/memory/put", "[1, 2]"), {
      status: 400,
      body: { error: "the body is not a JSON object" }
    });
    assert.deepEqual(await call(base, "alice-token", "GET", "/memory/everything"), {
      status: 404,
      body: { error: "no such route" }
    });
    assert.deepEqual(await call(base, "forged-token", "POST", "/memory/put", { scope: "user", content: "x" }), {
      status: 401,
      body: { error: "unknown caller" }
    });
    assert.equal((await store.list()).length, 0);
  } finally {
    close(server);
  }
});

test("an unknown caller is answered before its body is read, and its connection is closed", { timeout: 5000 }, async () => {
  const store = new InMemoryMemoryStore();
  const { server, base } = await listen(store);
  try {
    // A body that never ends: the reply can only come if the server does not wait for it.
    const reply = await new Promise<{ status: number | undefined; connection: string | undefined; body: string }>((resolve, reject) => {
      const req = httpRequest(`${base}/memory/put`, {
        method: "POST",
        headers: { authorization: "Bearer forged-token", "content-type": "application/json" }
      });
      req.on("error", () => {}); // the server closes the connection under the unfinished body
      req.on("response", (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (text: string) => (body += text));
        res.on("error", reject);
        const socketClosed = new Promise((done) => res.socket.once("close", done));
        res.on("end", () => {
          const answer = { status: res.statusCode, connection: res.headers.connection, body };
          void socketClosed.then(() => resolve(answer));
        });
      });
      req.flushHeaders();
    });
    assert.deepEqual(reply, { status: 401, connection: "close", body: JSON.stringify({ error: "unknown caller" }) });
    assert.equal((await store.list()).length, 0);
  } finally {
    close(server);
  }
});

test("step 4: past 1 MiB the request is destroyed, not read to its end", async () => {
  const chunk = Buffer.alloc(64 * 1024, "x");
  let produced = 0;
  const endless = new Readable({
    read() {
      produced += chunk.length;
      this.push(chunk);
    }
  });
  await assert.rejects(readJson(endless as unknown as IncomingMessage), { status: 413 });
  assert.equal(endless.destroyed, true);
  assert.ok(produced < 2 * 1024 * 1024, `read ${produced} bytes of an endless body`);

  // Over HTTP, the caller gets no answer: the connection is closed under it.
  const store = new InMemoryMemoryStore();
  const { server, base } = await listen(store);
  try {
    const huge = JSON.stringify({ scope: "user", content: "x".repeat(2 * 1024 * 1024) });
    await assert.rejects(call(base, "alice-token", "POST", "/memory/put", huge));
    assert.equal((await store.list()).length, 0);
  } finally {
    close(server);
  }
});

test("a store failure answers 500 with a fixed message, and is logged on the server", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const failing = new InMemoryMemoryStore();
  failing.search = async () => {
    throw new Error("connection to the database was lost at 10.0.0.7");
  };
  const { server, base } = await listen(failing);
  try {
    const reply = await call(base, "alice-token", "POST", "/memory/search", { query: "x", scope: "user" });
    assert.deepEqual(reply, { status: 500, body: { error: "internal error" } });
    assert.equal(logged.mock.callCount(), 1);
  } finally {
    close(server);
  }
});

test("main serves the bridge on loopback, over any store", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const store = new InMemoryMemoryStore();
  const server = await main(0, store);
  try {
    const { address, port } = server.address() as AddressInfo;
    assert.equal(address, "127.0.0.1");
    assert.deepEqual(log.mock.calls.map((c) => c.arguments), [[`memory bridge on http://127.0.0.1:${port}`]]);
    const base = `http://127.0.0.1:${port}`;
    const put = await call(base, "dan-token", "POST", "/memory/put", { scope: "org", content: "Globex ships on Mondays." });
    assert.equal(put.status, 200);
    const stored = (await store.list()).map((r) => [r.scope, r.orgId, r.ownerId, r.metadata?.writtenBy]);
    assert.deepEqual(stored, [["org", "globex", undefined, "dan"]]);
  } finally {
    close(server);
  }
});
