// `tokenSource` supplies every bearer token and no key is read; `fetch` sees every request. A
// `serviceAccount` object signs in at Google's token endpoint once and reuses the token. With no
// credentials at all, open() fails before any request and names the variables it looked for.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { VertexVectorSearchMemoryStore } from "@omega/core";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { vertexIndexFor, vertexVectorSearchStandIn } from "../../stand-ins-saas.ts";
import { fromKeyJson, main } from "./credentials.ts";

test("tokenSource supplies the bearer token and fetch sees every request", async () => {
  const vertex = vertexVectorSearchStandIn();
  let minted = 0;
  const sent = await withGlobalFetch(vertex.fetch, () =>
    main(vertexIndexFor(vertex.service), async () => `token-${++minted}`)
  );

  assert.deepEqual(sent, vertex.seen.map((request) => `${request.method} ${request.url}`));
  assert.equal(vertex.tokenRequests.length, 0, "no key, no token exchange");
  assert.deepEqual(vertex.seen.map((request) => request.headers.authorization), vertex.seen.map((_, i) => `Bearer token-${i + 1}`));
});

test("a serviceAccount object signs in once and reuses the token", async () => {
  const vertex = vertexVectorSearchStandIn();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serviceAccount = {
    client_email: "memory-bot@my-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  };
  await withGlobalFetch(vertex.fetch, () => fromKeyJson(vertexIndexFor(vertex.service), JSON.stringify(serviceAccount)));
  assert.equal(vertex.tokenRequests.length, 1);
  const api = vertex.seen.filter((request) => !request.url.startsWith("https://oauth2.googleapis.com"));
  assert.ok(api.length >= 3 && api.every((request) => request.headers.authorization === "Bearer ya29.token-for-tests"));
});

test("with no credentials open() names the variables it read", async () => {
  const names = ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"];
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  try {
    const vertex = vertexVectorSearchStandIn();
    await assert.rejects(
      VertexVectorSearchMemoryStore.open(vertexIndexFor(vertex.service)),
      /Vertex credentials are required; set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS/
    );
  } finally {
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
  }
});
