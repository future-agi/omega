// A signing `fetch` signs every request of the built-in client, the distribution check included,
// over the exact body and query string it then sends. The stand-in refuses unsigned requests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { OpenSearchMemoryStore } from "@omega/memory";
import { startSearchStandIn } from "../../search-stand-in.ts";
import { main, signedFetch, type RequestSigner, type SignableRequest } from "./signed-fetch.ts";

const AUTHORIZATION = "AWS4-HMAC-SHA256 Credential=stub/20260925/us-east-1/es/aws4_request";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function stubSigner() {
  const signed: SignableRequest[] = [];
  const signer: RequestSigner = {
    async sign(request) {
      signed.push(request);
      return {
        headers: { ...request.headers, authorization: AUTHORIZATION, "x-amz-content-sha256": sha256(request.body ?? "") }
      };
    }
  };
  return { signer, signed };
}

test("every request is signed, the distribution check first, over the body it sends", async (t) => {
  const server = await startSearchStandIn({ distribution: "opensearch", authorization: AUTHORIZATION });
  t.after(() => server.close());
  const { signer, signed } = stubSigner();
  const records = await main(server.url, signer);

  assert.deepEqual(records.map((record) => record.content), ["Snapshots are kept for thirty days."]);
  assert.equal(signed.length, server.requests.length, "one signature per request");
  assert.deepEqual([signed[0]?.method, signed[0]?.path], ["GET", "/"]);
  assert.ok(signed.every((request) => request.headers.host === new URL(server.url).host), "host is signed");
  const bulk = signed.find((request) => request.path.endsWith("/_bulk"));
  assert.deepEqual(bulk?.query, { refresh: "true" }, "the query string is signed apart from the path");
});

test("the signed body hash matches the body that is sent", async (t) => {
  const server = await startSearchStandIn({ distribution: "opensearch", authorization: AUTHORIZATION });
  t.after(() => server.close());
  const sent: { body: string; hash: string | undefined }[] = [];
  const recording: typeof fetch = (input, init) => {
    const headers = init?.headers as Record<string, string>;
    sent.push({ body: typeof init?.body === "string" ? init.body : "", hash: headers["x-amz-content-sha256"] });
    assert.equal(headers.host, undefined, "fetch sets Host from the URL itself");
    return fetch(input, init);
  };
  const store = await OpenSearchMemoryStore.open({
    opensearch: { url: server.url, fetch: signedFetch(stubSigner().signer, recording) }
  });
  await store.put({ scope: "global", content: "Snapshots are kept for thirty days.", tags: [], importance: 0.5 });
  await store.close();
  assert.ok(sent.length > 3);
  assert.ok(sent.every(({ body, hash }) => hash === sha256(body)));
});

test("without the signer, the cluster refuses the distribution check and nothing is created", async (t) => {
  const server = await startSearchStandIn({ distribution: "opensearch", authorization: AUTHORIZATION });
  t.after(() => server.close());
  await assert.rejects(OpenSearchMemoryStore.open({ opensearch: { url: server.url } }), /GET \/ -> 401/);
  assert.equal(server.indices.size, 0);
});
