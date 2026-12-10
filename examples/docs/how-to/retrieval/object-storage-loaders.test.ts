// Loads a Markdown file and a CSV file from S3, Cloud Storage and Azure Blob stand-ins served by an injected
// fetch: no network, no credentials, no cloud SDK.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import type { ObjectStorageFetch, ObjectStorageSkip } from "@omega/core";
import { loadFromAzure, loadFromGcs, loadFromS3, loadFromSdk, main } from "./object-storage-loaders.ts";

const FILES: Record<string, string> = {
  "handbook/returns.md": "Opened items can be returned within thirty days.\nRefunds follow in fourteen days.",
  "handbook/rates.csv": "region,rate\neu,4.5\nus,3.9\n",
  "handbook/logo.png": "not text"
};
const listing = (url: URL): { s3: string; gcs: string; azure: string } => {
  const entries = Object.entries(FILES).filter(([key]) => key.startsWith(url.searchParams.get("prefix") ?? ""));
  return {
    s3: `<ListBucketResult><IsTruncated>false</IsTruncated>${entries.map(([key, body]) => `<Contents><Key>${key}</Key><Size>${body.length}</Size></Contents>`).join("")}</ListBucketResult>`,
    gcs: JSON.stringify({ items: entries.map(([name, body]) => ({ name, size: String(body.length) })) }),
    azure: `<EnumerationResults><Blobs>${entries.map(([name, body]) => `<Blob><Name>${name}</Name><Properties><Content-Length>${body.length}</Content-Length></Properties></Blob>`).join("")}</Blobs><NextMarker /></EnumerationResults>`
  };
};

/** Stand-in stores. They record each request's URL and headers. */
const requests: Array<{ url: string; headers: Record<string, string> }> = [];
const fetch: ObjectStorageFetch = async (target, init) => {
  requests.push({ url: target, headers: init.headers });
  const url = new URL(target);
  const key = decodeURIComponent(url.pathname.split("/").slice(url.hostname === "storage.googleapis.com" ? 6 : url.hostname.endsWith("blob.core.windows.net") ? 2 : 1).join("/"));
  const isList = url.searchParams.has("list-type") || url.searchParams.get("comp") === "list" || url.pathname.endsWith("/o");
  if (isList) {
    const lists = listing(url);
    return new Response(url.hostname.endsWith("amazonaws.com") ? lists.s3 : url.hostname === "storage.googleapis.com" ? lists.gcs : lists.azure);
  }
  return Object.hasOwn(FILES, key) ? new Response(FILES[key]) : new Response("missing", { status: 404 });
};

// The example imports the @omega/core root, whose first load can be slow on a busy runner.
const TIMEOUT = { timeout: 60_000 };

if (process.argv.includes("--example")) {
  await main(fetch);
} else {
  test("S3 loads the .md and .csv under the prefix and signs each request", TIMEOUT, async () => {
    requests.length = 0;
    const docs = await loadFromS3({ accessKeyId: "fixture-key-id", secretAccessKey: "fixture-secret-value" }, fetch);
    assert.deepEqual(docs.map((doc) => doc.metadata.key), ["handbook/returns.md", "handbook/rates.csv", "handbook/rates.csv"]);
    assert.equal(docs[0]!.metadata.source, "s3://kestrel-docs/handbook/returns.md");
    assert.ok(requests.every((request) => request.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ")));
  });

  test("Cloud Storage asks for a token before every request", TIMEOUT, async () => {
    requests.length = 0;
    let calls = 0;
    const docs = await loadFromGcs(async () => `token-${++calls}`, fetch);
    assert.equal(docs.length, 3);
    assert.equal(calls, requests.length);
    assert.deepEqual(requests.map((request) => request.headers.authorization), requests.map((_, index) => `Bearer token-${index + 1}`));
  });

  test("Azure keeps the SAS out of every document and reports the skipped file", TIMEOUT, async () => {
    const skipped: ObjectStorageSkip[] = [];
    const docs = await loadFromAzure("sv=2023-11-03&sp=rl&sig=fixture", skipped, fetch);
    assert.equal(docs.length, 3);
    assert.ok(!JSON.stringify(docs).includes("sig="));
    assert.deepEqual(skipped, [{ source: "https://kestrel.blob.core.windows.net/docs/handbook/logo.png", reason: "unsupported_extension" }]);
  });

  test("an SDK bucket adapts to the same loader", TIMEOUT, async () => {
    const bytes = new TextEncoder().encode("From the SDK.");
    const docs = await loadFromSdk({
      listPage: async () => ({ keys: [{ name: "a.md", bytes: bytes.length }, { name: "b.bin", bytes: 1 }] }),
      read: async () => bytes
    }, "vendor://docs");
    assert.deepEqual(docs, [{ pageContent: "From the SDK.", metadata: { source: "vendor://docs/a.md", key: "a.md", size: bytes.length, provider: "s3" } }]);
  });

  test("check that it works: the command prints one line per document", TIMEOUT, () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
    const output = execFileSync(process.execPath, [
      "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
      "examples/docs/how-to/retrieval/object-storage-loaders.test.ts", "--example"
    ], { encoding: "utf8", env, timeout: 60_000 });
    assert.equal(output, [
      "s3 handbook/returns.md: Opened items can be returned within thirty days.",
      "s3 handbook/rates.csv: region: eu",
      "s3 handbook/rates.csv: region: us",
      "gcs handbook/returns.md: Opened items can be returned within thirty days.",
      "gcs handbook/rates.csv: region: eu",
      "gcs handbook/rates.csv: region: us",
      "azure-blob handbook/returns.md: Opened items can be returned within thirty days.",
      "azure-blob handbook/rates.csv: region: eu",
      "azure-blob handbook/rates.csv: region: us",
      "skipped: https://kestrel.blob.core.windows.net/docs/handbook/logo.png (unsupported_extension)",
      ""
    ].join("\n"));
  });
}
