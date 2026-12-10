// `chroma` builds the fetch client: every request goes to `url` under the tenant's database path,
// with the token as a bearer token, through `fetch` when one is given. `client` replaces the fetch
// client entirely; its paths are relative to the database. With no options the store uses
// http://127.0.0.1:8000, `default_tenant` and `default_database`, with no credentials.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ChromaMemoryStore } from "@omega/memory";
import { createChromaStandIn } from "../../chroma-server.ts";
import { http, liveSkip } from "../../live-server.ts";
import { withServed } from "../../wire.ts";
import { main } from "./transport.ts";

const URL_DEFAULT = "http://127.0.0.1:8000";

test("chroma options, a custom fetch, and a custom client", async () => {
  const chroma = createChromaStandIn();
  const { result, calls } = await withServed(URL_DEFAULT, (m, p, b) => chroma.handle(m, p, b), () => main(URL_DEFAULT, "docs-example-token"));
  assert.ok(result.fetched >= 3);
  for (const call of calls.slice(0, result.fetched)) {
    assert.ok(call.url.startsWith(`${URL_DEFAULT}/api/v2/tenants/acme/databases/agents/collections`));
    assert.equal(call.headers.authorization, "Bearer docs-example-token");
  }
  assert.deepEqual(result.seen, [
    "POST /collections",
    "POST /collections",
    `POST /collections/${chroma.collections.get("default_tenant/default_database/omega_memory_records")!.id}/get`
  ]);
  assert.equal(calls.length, result.fetched + result.seen.length, "the ignored URL was never contacted");
  assert.ok(chroma.collections.has("acme/agents/omega_memory_records"));
});

test("with no options the store uses the defaults and sends no credentials", async () => {
  const chroma = createChromaStandIn();
  const { calls } = await withServed(URL_DEFAULT, (m, p, b) => chroma.handle(m, p, b), () => ChromaMemoryStore.open());
  assert.ok(calls.every((call) => call.path.startsWith("/api/v2/tenants/default_tenant/databases/default_database/")));
  assert.ok(calls.every((call) => call.headers.authorization === undefined));
});

/**
 * A reverse proxy that answers 401 unless the request carries `Authorization: Bearer <token>`, and
 * forwards the rest to `target`. Chroma 1.x has no built-in authentication, so a token check like
 * this one in front of the server is how a self-hosted Chroma asks for `authToken`.
 */
async function startBearerProxy(target: string, token: string) {
  const forwarded: string[] = [];
  let refused = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        refused += 1;
        response.writeHead(401, { "content-type": "application/json" }).end('{"error":"missing or wrong bearer token"}');
        return;
      }
      forwarded.push(`${request.method} ${request.url}`);
      const body = chunks.length > 0 ? Buffer.concat(chunks) : null;
      const answer = await fetch(`${target}${request.url}`, {
        method: request.method ?? "GET",
        headers: body === null ? {} : { "content-type": "application/json" },
        body
      });
      response.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    forwarded,
    refused: () => refused,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

// Live: docker run -d --name omega-chroma -p 8000:8000 chromadb/chroma:1.0.15
//       OMEGA_TEST_CHROMA_URL=http://127.0.0.1:8000 node scripts/docs/run-snippets.mjs --only chroma-store-options/transport
// The test puts the bearer-token proxy above in front of the server. It creates the `acme` tenant
// when missing (Chroma has no call to delete a tenant, so it stays) and the `agents` database,
// which it deletes again with every collection it created.
test(
  "live: through a bearer-token proxy in front of a real Chroma, the example's authToken reaches every request",
  { skip: liveSkip("OMEGA_TEST_CHROMA_URL", "docker run -p 8000:8000 chromadb/chroma:1.0.15") },
  async (t) => {
    const url = process.env.OMEGA_TEST_CHROMA_URL!.replace(/\/$/, "");
    const agents = `${url}/api/v2/tenants/acme/databases/agents`;
    const defaults = `${url}/api/v2/tenants/default_tenant/databases/default_database/collections`;
    const { status: tenant } = await http("GET", `${url}/api/v2/tenants/acme`, undefined, [404]);
    if (tenant === 200) {
      const { status: database } = await http("GET", agents, undefined, [404]);
      assert.equal(database, 404, `database acme/agents already exists on ${url}; use an empty server`);
    }
    for (const name of ["omega_memory_records", "omega_memory_vectors"]) {
      const { status } = await http("GET", `${defaults}/${name}`, undefined, [404]);
      assert.equal(status, 404, `${name} already exists on ${url}; use an empty server`);
    }
    if (tenant === 404) await http("POST", `${url}/api/v2/tenants`, { name: "acme" });
    await http("POST", `${url}/api/v2/tenants/acme/databases`, { name: "agents" });
    const token = randomUUID();
    const proxy = await startBearerProxy(url, token);
    t.after(async () => {
      await proxy.close();
      for (const name of ["omega_memory_records", "omega_memory_vectors"]) {
        await http("DELETE", `${defaults}/${name}`, undefined, [404]);
      }
      await http("DELETE", agents, undefined, [404]);
    });

    await assert.rejects(
      ChromaMemoryStore.open({ chroma: { url: proxy.url, tenant: "acme", database: "agents" } }),
      /-> 401/,
      "no token: the proxy refuses the first request"
    );
    assert.equal(proxy.refused(), 1);
    assert.equal(proxy.forwarded.length, 0);

    const result = await main(proxy.url, token);
    assert.ok(result.fetched >= 3);
    assert.equal(result.seen.length, 3);
    assert.deepEqual(result.seen.slice(0, 2), ["POST /collections", "POST /collections"]);
    assert.match(result.seen[2]!, /^POST \/collections\/[0-9a-f-]{36}\/get$/);
    assert.equal(proxy.forwarded.length, result.fetched + result.seen.length, "every request carried the token");
    assert.equal(proxy.refused(), 1);
    const created = (await http("GET", `${agents}/collections`)).json as { name: string }[];
    assert.deepEqual(created.map((collection) => collection.name).sort(), ["omega_memory_records", "omega_memory_vectors"]);
  }
);
