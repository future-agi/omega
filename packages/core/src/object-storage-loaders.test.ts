import { afterEach, expect, it, vi } from "vitest";
import { signAwsRequestV4 } from "@omega/memory/backends";
import { docxPackage, paragraph, pptxPackage, textShape } from "./office-package.fixture.js";

// Deterministic fixtures only: a stand-in fetch serves canned listings and bytes. No network, no cloud SDK.
const load = () => import("./object-storage-loaders.js");
// The module pulls in the @omega/memory/backends barrel; its first import can be slow on a loaded runner.
vi.setConfig({ testTimeout: 60_000 });

afterEach(() => { vi.useRealTimers(); });

const credentials = { accessKeyId: "fixture-key-id", secretAccessKey: "fixture-secret-value" } as const;
const encoder = new TextEncoder();

interface Reply { status?: number; body?: string | Uint8Array }
interface Call { url: string; method: string; headers: Record<string, string> }

/** A recording `ObjectStorageFetch` that answers each URL from `handler` and streams the body in 64 KiB chunks. */
function stand(handler: (url: string, call: Call) => Reply | Promise<Reply>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: { method: "GET"; headers: Record<string, string>; signal: AbortSignal }) => {
    const call = { url, method: init.method, headers: { ...init.headers } };
    calls.push(call);
    const reply = await handler(url, call);
    const bytes = typeof reply.body === "string" ? encoder.encode(reply.body) : reply.body ?? new Uint8Array();
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.byteLength) { controller.close(); return; }
        controller.enqueue(bytes.subarray(offset, offset + 65536));
        offset += 65536;
      }
    });
    return { status: reply.status ?? 200, url, headers: { get: () => null }, body };
  };
  return { fetch, calls };
}

/** A minimal text PDF (the same construction as document-loaders.test.ts). */
function buildPdf(pages: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ");
  const fontRef = 3 + pages.length * 2;
  objects.push("<</Type/Catalog/Pages 2 0 R>>");
  objects.push(`<</Type/Pages/Kids[${kids}]/Count ${pages.length}/Resources<</Font<</F1 ${fontRef} 0 R>>>>>>`);
  pages.forEach((text, index) => {
    objects.push(`<</Type/Page/Parent 2 0 R/Contents ${4 + index * 2} 0 R>>`);
    const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/([()\\])/g, "\\$1")}) Tj ET`;
    objects.push(`<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  objects.push("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  let pdf = "%PDF-1.4\n";
  objects.forEach((body, index) => { pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  pdf += `trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`;
  return encoder.encode(pdf);
}

const s3Page = (entries: ReadonlyArray<[string, number]>, next?: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bucket</Name>`
  + `<IsTruncated>${next === undefined ? "false" : "true"}</IsTruncated>${next === undefined ? "" : `<NextContinuationToken>${next}</NextContinuationToken>`}`
  + entries.map(([key, size]) => `<Contents><Key>${key}</Key><Size>${size}</Size></Contents>`).join("") + "</ListBucketResult>";

const azurePage = (entries: ReadonlyArray<[string, number]>, next: string | undefined, bom = false) =>
  `${bom ? "﻿" : ""}<?xml version="1.0" encoding="utf-8"?><EnumerationResults ServiceEndpoint="https://acct.blob.core.windows.net/" ContainerName="cont"><Blobs>`
  + entries.map(([name, size]) => `<Blob><Name>${name}</Name><Properties><Content-Length>${size}</Content-Length></Properties></Blob>`).join("")
  + `</Blobs>${next === undefined ? "<NextMarker />" : `<NextMarker>${next}</NextMarker>`}</EnumerationResults>`;

const gcsPage = (entries: ReadonlyArray<[string, number]>, next?: string) =>
  JSON.stringify({ items: entries.map(([name, size]) => ({ name, size: String(size) })), ...(next === undefined ? {} : { nextPageToken: next }) });

/** Run `fn` and return what it throws or rejects with, so a synchronous and an asynchronous refusal read the same. */
async function failure(fn: () => unknown): Promise<{ code?: string; provider?: string; stage?: string; status?: number; message: string; name: string }> {
  try { await fn(); } catch (error) { return error as never; }
  throw new Error("expected a rejection");
}

/** An in-memory `ObjectStorageClient` over `files`, recording its calls. */
function memoryClient(files: Record<string, Uint8Array | string>, provider: "s3" | "gcs" | "azure-blob" = "s3") {
  const bytes = (key: string) => { const value = files[key]!; return typeof value === "string" ? encoder.encode(value) : value; };
  const lists: Array<{ prefix: string; token?: string; pageSize: number }> = [];
  const gets: string[] = [];
  return {
    lists, gets,
    client: {
      provider,
      async list(request: { prefix: string; token?: string; pageSize: number; signal: AbortSignal }) {
        lists.push({ prefix: request.prefix, ...(request.token === undefined ? {} : { token: request.token }), pageSize: request.pageSize });
        return { objects: Object.keys(files).map((key) => ({ key, size: bytes(key).byteLength })) };
      },
      async get(key: string) { gets.push(key); return bytes(key); },
      sourceOf: (key: string) => `s3://bkt/${key}`
    }
  };
}

it("s3 lists every page under the prefix with list-type 2 and continuation-token", async () => {
  const { loadS3Documents } = await load();
  const { fetch, calls } = stand((url) => {
    const u = new URL(url);
    if (u.searchParams.get("list-type") === "2") {
      return u.searchParams.get("continuation-token") === null
        ? { body: s3Page([["docs/a.md", 3]], "tok-1") }
        : { body: s3Page([["docs/b.md", 3]]) };
    }
    return { body: u.pathname.endsWith("a.md") ? "aaa" : "bbb" };
  });
  const docs = await loadS3Documents({ bucket: "my-bucket", region: "us-east-1", credentials, fetch, prefix: "docs/" });
  expect(docs.map((doc) => doc.pageContent)).toEqual(["aaa", "bbb"]);
  const lists = calls.filter((call) => new URL(call.url).searchParams.has("list-type"));
  expect(lists).toHaveLength(2);
  expect(new URL(lists[0]!.url).host).toBe("my-bucket.s3.us-east-1.amazonaws.com");
  expect(new URL(lists[0]!.url).searchParams.get("prefix")).toBe("docs/");
  expect(new URL(lists[0]!.url).searchParams.get("continuation-token")).toBeNull();
  expect(new URL(lists[1]!.url).searchParams.get("continuation-token")).toBe("tok-1");
  for (const call of calls) {
    expect(call.method).toBe("GET");
    expect(call.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=fixture-key-id\//u);
    expect(call.headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/u);
  }
  expect(docs[0]!.metadata).toMatchObject({ source: "s3://my-bucket/docs/a.md", key: "docs/a.md", size: 3, provider: "s3" });
  const custom = stand((url) => (new URL(url).searchParams.has("list-type") ? { body: s3Page([["a.md", 1]]) } : { body: "x" }));
  await loadS3Documents({ bucket: "b", region: "auto", credentials, fetch: custom.fetch, endpoint: "http://127.0.0.1:9000" });
  expect(custom.calls[0]!.url.startsWith("http://127.0.0.1:9000/b?")).toBe(true);
  expect(custom.calls[1]!.url).toBe("http://127.0.0.1:9000/b/a.md");
});

it("the loaders, client factories and error class are exported from the package root", async () => {
  const root = await import("./index.js");
  for (const name of ["loadObjectStorageDocuments", "loadS3Documents", "loadGcsDocuments", "loadAzureBlobDocuments",
    "s3ObjectStorageClient", "gcsObjectStorageClient", "azureBlobObjectStorageClient", "ObjectStorageLoaderError"]) {
    expect(typeof Reflect.get(root, name), name).toBe("function");
  }
}, 60_000);

it("s3 uses path-style URLs on the regional host for a bucket name with a dot", async () => {
  const { loadS3Documents } = await load();
  const { fetch, calls } = stand((url) => (new URL(url).searchParams.has("list-type") ? { body: s3Page([["docs/a.md", 3]]) } : { body: "aaa" }));
  const docs = await loadS3Documents({ bucket: "docs.example.com", region: "eu-west-1", credentials, fetch, prefix: "docs/" });
  expect(docs.map((doc) => doc.pageContent)).toEqual(["aaa"]);
  expect(calls).toHaveLength(2);
  const list = new URL(calls[0]!.url);
  expect(list.host).toBe("s3.eu-west-1.amazonaws.com");
  expect(list.pathname).toBe("/docs.example.com");
  expect(list.searchParams.get("list-type")).toBe("2");
  expect(calls[1]!.url).toBe("https://s3.eu-west-1.amazonaws.com/docs.example.com/docs/a.md");
  for (const call of calls) expect(call.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=fixture-key-id\//u);
  expect(docs[0]!.metadata.source).toBe("s3://docs.example.com/docs/a.md");
});

it("s3 signs a prefix and key with a space and a non-ASCII character as %20, encoded once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = new Date("2026-03-04T05:06:07Z");
  vi.setSystemTime(now);
  const { loadS3Documents } = await load();
  const key = "my docs/café notes/a b.md";
  const { fetch, calls } = stand((url) => (new URL(url).searchParams.has("list-type") ? { body: s3Page([[key, 2]]) } : { body: "ok" }));
  await loadS3Documents({ bucket: "my-bucket", region: "eu-west-1", credentials, fetch, prefix: "my docs/café notes/" });
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    const { pathname, search } = new URL(call.url);
    expect(call.url).not.toMatch(/\+/u);
    expect(call.url).not.toContain("%25");
    expect(`${pathname}${search}`).not.toContain(" ");
    const expected = signAwsRequestV4({ method: "GET", url: call.url, headers: {}, region: "eu-west-1", service: "s3", credentials, now, contentSha256Header: true });
    expect(call.headers.authorization).toBe(expected.headers.authorization);
    expect(call.headers["x-amz-date"]).toBe("20260304T050607Z");
  }
  expect(calls[0]!.url).toContain("prefix=my%20docs%2Fcaf%C3%A9%20notes%2F");
  expect(calls[1]!.url).toBe("https://my-bucket.s3.eu-west-1.amazonaws.com/my%20docs/caf%C3%A9%20notes/a%20b.md");
  const signed = signAwsRequestV4({ method: "GET", url: calls[1]!.url, headers: {}, region: "eu-west-1", service: "s3", credentials, now, contentSha256Header: true });
  expect(signed.canonicalRequest.split("\n")[1]).toBe("/my%20docs/caf%C3%A9%20notes/a%20b.md");
});

it("gcs lists with pageToken and downloads with alt=media and a bearer token", async () => {
  const { loadGcsDocuments } = await load();
  const { fetch, calls } = stand((url) => {
    const u = new URL(url);
    if (u.pathname === "/storage/v1/b/my-bucket/o") {
      return u.searchParams.get("pageToken") === null ? { body: gcsPage([["a/b c.txt", 5]], "next-1") } : { body: gcsPage([["z.md", 1]]) };
    }
    return { body: u.pathname.endsWith("z.md") ? "z" : "hello" };
  });
  const docs = await loadGcsDocuments({ bucket: "my-bucket", accessToken: "fixture-token", fetch, prefix: "a/", pageSize: 50 });
  expect(docs.map((doc) => doc.pageContent)).toEqual(["hello", "z"]);
  expect(calls.map((call) => call.url)).toEqual([
    "https://storage.googleapis.com/storage/v1/b/my-bucket/o?prefix=a%2F&maxResults=50",
    "https://storage.googleapis.com/storage/v1/b/my-bucket/o/a%2Fb%20c.txt?alt=media",
    "https://storage.googleapis.com/storage/v1/b/my-bucket/o?prefix=a%2F&pageToken=next-1&maxResults=50",
    "https://storage.googleapis.com/storage/v1/b/my-bucket/o/z.md?alt=media"
  ]);
  for (const call of calls) expect(call.headers.authorization).toBe("Bearer fixture-token");
  expect(docs[0]!.metadata).toMatchObject({ source: "gs://my-bucket/a/b c.txt", key: "a/b c.txt", size: 5, provider: "gcs" });
});

it("azure parses a listing with a byte order mark and stops at an empty NextMarker", async () => {
  const { loadAzureBlobDocuments } = await load();
  const { fetch, calls } = stand((url) => {
    const u = new URL(url);
    if (u.searchParams.get("comp") === "list") {
      return u.searchParams.get("marker") === null
        ? { body: azurePage([["one.md", 3]], "m-1", true) }
        : { body: azurePage([["two.md", 3]], undefined) };
    }
    return { body: u.pathname.endsWith("one.md") ? "one" : "two" };
  });
  const docs = await loadAzureBlobDocuments({ account: "acct", container: "cont", accessToken: "fixture-token", fetch, prefix: "" });
  expect(docs.map((doc) => doc.pageContent)).toEqual(["one", "two"]);
  expect(calls).toHaveLength(4);
  const first = new URL(calls[0]!.url);
  expect(first.origin + first.pathname).toBe("https://acct.blob.core.windows.net/cont");
  expect(first.searchParams.get("restype")).toBe("container");
  expect(first.searchParams.get("maxresults")).toBe("1000");
  expect(new URL(calls[2]!.url).searchParams.get("marker")).toBe("m-1");
  for (const call of calls) {
    expect(call.headers["x-ms-version"]).toBe("2023-11-03");
    expect(call.headers.authorization).toBe("Bearer fixture-token");
  }
});

it("azure sends the SAS only in the request URL and never in metadata.source", async () => {
  const { loadAzureBlobDocuments } = await load();
  const sasToken = "sv=2023-11-03&sp=rl&sig=fixture";
  const { fetch, calls } = stand((url) => (new URL(url).searchParams.get("comp") === "list" ? { body: azurePage([["a.md", 2]], undefined) } : { body: "hi" }));
  const docs = await loadAzureBlobDocuments({ account: "acct", container: "cont", sasToken, fetch });
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(new URL(call.url).searchParams.get("sig")).toBe("fixture");
    expect(new URL(call.url).searchParams.get("sv")).toBe("2023-11-03");
    expect(call.headers.authorization).toBeUndefined();
    expect(JSON.stringify(call.headers)).not.toContain("fixture");
  }
  expect(docs[0]!.metadata.source).toBe("https://acct.blob.core.windows.net/cont/a.md");
  expect(JSON.stringify(docs)).not.toContain("sig=");
  expect(JSON.stringify(docs)).not.toContain("fixture");
});

it("dispatches by key extension to the pdf, docx, pptx, html, csv, json, jsonl and text parsers", async () => {
  const { loadObjectStorageDocuments } = await load();
  const { client } = memoryClient({
    "d/a.pdf": buildPdf(["Page one text", "Page two text"]),
    "d/b.docx": docxPackage({ body: paragraph("Contract body") }),
    "d/c.pptx": pptxPackage([{ shapes: textShape("Slide one") }, { shapes: textShape("Slide two") }]),
    "d/d.html": "<html><head><title>Kestrel</title></head><body><main><h1>Policy</h1><p>Returns within thirty days.</p></main></body></html>",
    "d/e.csv": "name,note\nAda,first\nGrace,second\n",
    "d/f.json": '[{"a":1},{"a":2}]',
    "d/g.jsonl": '{"a":1}\n{"a":2}\n{"a":3}\n',
    "d/h.txt": "plain text",
    "d/i.MD": "# upper-case extension"
  });
  const docs = await loadObjectStorageDocuments(client);
  const by = (key: string) => docs.filter((doc) => doc.metadata.key === key);
  expect(by("d/a.pdf").map((doc) => [doc.pageContent, doc.metadata.page, doc.metadata.totalPages])).toEqual([["Page one text", 1, 2], ["Page two text", 2, 2]]);
  expect(by("d/b.docx").map((doc) => doc.pageContent)).toEqual(["Contract body"]);
  expect(by("d/c.pptx").map((doc) => [doc.pageContent, doc.metadata.slide, doc.metadata.totalSlides])).toEqual([["Slide one", 1, 2], ["Slide two", 2, 2]]);
  expect(by("d/d.html")).toHaveLength(1);
  expect(by("d/d.html")[0]!.pageContent).toContain("Returns within thirty days.");
  expect(by("d/d.html")[0]!.metadata.title).toBe("Kestrel");
  expect(by("d/e.csv").map((doc) => [doc.pageContent, doc.metadata.row])).toEqual([["name: Ada\nnote: first", 0], ["name: Grace\nnote: second", 1]]);
  expect(by("d/f.json").map((doc) => doc.pageContent)).toEqual(['{"a":1}', '{"a":2}']);
  expect(by("d/g.jsonl").map((doc) => doc.metadata.seq)).toEqual([0, 1, 2]);
  expect(by("d/h.txt")).toEqual([{ pageContent: "plain text", metadata: { source: "s3://bkt/d/h.txt", key: "d/h.txt", size: 10, provider: "s3" } }]);
  expect(by("d/i.MD")).toHaveLength(1);
  for (const doc of docs) {
    expect(doc.metadata.source).toBe(`s3://bkt/${String(doc.metadata.key)}`);
    expect(doc.metadata.provider).toBe("s3");
    expect(typeof doc.metadata.size).toBe("number");
  }
});

it("skips keys outside extensions and folder keys without a download", async () => {
  const { loadObjectStorageDocuments } = await load();
  const { client, gets } = memoryClient({ "a/": "", "a/pic.png": "x", "a/../b.md": "x", "./c.md": "x", "a/ok.md": "ok", "a/notes.txt.bak": "x" });
  const skipped: Array<{ source: string; reason: string }> = [];
  const docs = await loadObjectStorageDocuments(client, { onSkip: (skip) => { skipped.push(skip); } });
  expect(docs.map((doc) => doc.metadata.key)).toEqual(["a/ok.md"]);
  expect(gets).toEqual(["a/ok.md"]);
  expect(skipped.map((skip) => skip.reason)).toEqual(["unsupported_extension", "unsupported_extension", "unsupported_extension", "unsupported_extension"]);
  expect(skipped.map((skip) => skip.source).sort()).toEqual(["s3://bkt/./c.md", "s3://bkt/a/../b.md", "s3://bkt/a/notes.txt.bak", "s3://bkt/a/pic.png"]);
  const narrowed = memoryClient({ "a.md": "m", "b.txt": "t" });
  const only = await loadObjectStorageDocuments(narrowed.client, { extensions: [".txt"] });
  expect(only.map((doc) => doc.metadata.key)).toEqual(["b.txt"]);
  expect(narrowed.gets).toEqual(["b.txt"]);
});

it("skips an object over maxObjectBytes by listed size before the GET and caps the streamed body", async () => {
  const { loadGcsDocuments, loadObjectStorageDocuments } = await load();
  const big = memoryClient({ "big.md": "x".repeat(100), "small.md": "ok" });
  const skipped: Array<{ source: string; reason: string }> = [];
  const docs = await loadObjectStorageDocuments(big.client, { maxObjectBytes: 50, onSkip: (skip) => { skipped.push(skip); } });
  expect(docs.map((doc) => doc.metadata.key)).toEqual(["small.md"]);
  expect(big.gets).toEqual(["small.md"]);
  expect(skipped).toEqual([{ source: "s3://bkt/big.md", reason: "too_large" }]);
  expect((await failure(() => loadObjectStorageDocuments(big.client, { maxObjectBytes: 50, skipUnreadable: false }))).code).toBe("too_large");
  // The listing claims 10 bytes but the stream carries 200: the stream is cut at the cap.
  let delivered = 0;
  const fetch = async (url: string) => {
    if (url.includes("alt=media")) {
      const stream = new ReadableStream<Uint8Array>({ pull(controller) { delivered += 10; controller.enqueue(new Uint8Array(10).fill(97)); } });
      return { status: 200, url, headers: { get: () => null }, body: stream };
    }
    return { status: 200, url, headers: { get: () => null }, body: new Response(gcsPage([["liar.md", 10]])).body };
  };
  const skippedStream: Array<{ source: string; reason: string }> = [];
  const result = await loadGcsDocuments({ bucket: "bkt", accessToken: "fixture-token", fetch, maxObjectBytes: 50, onSkip: (skip) => { skippedStream.push(skip); } });
  expect(result).toEqual([]);
  expect(skippedStream).toEqual([{ source: "gs://bkt/liar.md", reason: "too_large" }]);
  expect(delivered).toBeLessThan(200);
});

it("stops at maxObjects and fails with too_large past maxTotalBytes", async () => {
  const { loadObjectStorageDocuments } = await load();
  const three = memoryClient({ "a.md": "aa", "b.md": "bb", "c.md": "cc" });
  const docs = await loadObjectStorageDocuments(three.client, { maxObjects: 2 });
  expect(docs.map((doc) => doc.metadata.key)).toEqual(["a.md", "b.md"]);
  expect(three.gets).toEqual(["a.md", "b.md"]);
  const totals = memoryClient({ "a.md": "x".repeat(10), "b.md": "y".repeat(10) });
  const error = await failure(() => loadObjectStorageDocuments(totals.client, { maxTotalBytes: 15 }));
  expect(error).toMatchObject({ name: "ObjectStorageLoaderError", code: "too_large", provider: "s3", stage: "get" });
  expect(totals.gets).toEqual(["a.md"]);
});

it("a repeated page token or an over-cap listing body fails with invalid_response", async () => {
  const { loadS3Documents, loadGcsDocuments } = await load();
  const repeating = stand(() => ({ body: s3Page([["a.md", 1]], "same") }));
  expect(await failure(() => loadS3Documents({ bucket: "b", region: "us-east-1", credentials, fetch: repeating.fetch })))
    .toMatchObject({ code: "invalid_response", provider: "s3", stage: "list" });
  const endless = (() => { let n = 0; return stand(() => ({ body: gcsPage([], `t${n++}`) })); })();
  expect(await failure(() => loadGcsDocuments({ bucket: "b", accessToken: "fixture-token", fetch: endless.fetch, maxListPages: 3 })))
    .toMatchObject({ code: "invalid_response", stage: "list" });
  expect(endless.calls).toHaveLength(3);
  const huge = stand(() => ({ body: new Uint8Array(8 * 1024 * 1024 + 1).fill(32) }));
  expect(await failure(() => loadS3Documents({ bucket: "b", region: "us-east-1", credentials, fetch: huge.fetch })))
    .toMatchObject({ code: "invalid_response", stage: "list" });
  for (const body of ["{not json", gcsPage([["", 1]]), JSON.stringify({ items: [{ name: "a.md", size: "-1" }] }), JSON.stringify({ items: [{ name: "a.md", size: "1.5" }] })]) {
    const bad = stand(() => ({ body }));
    expect((await failure(() => loadGcsDocuments({ bucket: "b", accessToken: "fixture-token", fetch: bad.fetch }))).code).toBe("invalid_response");
  }
  const brokenXml = stand(() => ({ body: "<ListBucketResult><Contents>" }));
  expect((await failure(() => loadS3Documents({ bucket: "b", region: "us-east-1", credentials, fetch: brokenXml.fetch }))).code).toBe("invalid_response");
  const dtd = stand(() => ({ body: '<!DOCTYPE x [<!ENTITY a "b">]><ListBucketResult/>' }));
  expect((await failure(() => loadS3Documents({ bucket: "b", region: "us-east-1", credentials, fetch: dtd.fetch }))).code).toBe("invalid_response");
});

it("skipUnreadable true reports a damaged object to onSkip and false throws unreadable", async () => {
  const { loadObjectStorageDocuments } = await load();
  const files = { "bad.pdf": "this is not a pdf", "bin.txt": new Uint8Array([0xff, 0xfe, 0xfd]), "good.md": "fine" };
  const skipped: Array<{ source: string; reason: string }> = [];
  const docs = await loadObjectStorageDocuments(memoryClient(files).client, { onSkip: (skip) => { skipped.push(skip); } });
  expect(docs.map((doc) => doc.metadata.key)).toEqual(["good.md"]);
  expect(skipped).toEqual([{ source: "s3://bkt/bad.pdf", reason: "unreadable" }, { source: "s3://bkt/bin.txt", reason: "unreadable" }]);
  const error = await failure(() => loadObjectStorageDocuments(memoryClient(files).client, { skipUnreadable: false }));
  expect(error).toMatchObject({ name: "ObjectStorageLoaderError", code: "unreadable", provider: "s3", stage: "parse" });
  expect(error.message).not.toContain("bad.pdf");
  const quiet = await loadObjectStorageDocuments(memoryClient(files).client);
  expect(quiet).toHaveLength(1);
});

it("errors carry code, provider, stage and status only, never bucket, key, prefix, token or body", async () => {
  const { loadS3Documents, loadGcsDocuments, loadAzureBlobDocuments } = await load();
  const secrets = ["secret-bucket", "secret/prefix/", "secret/prefix/key.md", "body-marker", "fixture-token", "sig=fixture", "fixture-secret-value", "fixture-key-id"];
  const expectClean = (error: object) => {
    const dump = JSON.stringify([Object.getOwnPropertyNames(error).map((name) => String(Reflect.get(error, name))), String((error as Error).stack ?? "").split("\n")[0]]);
    for (const secret of secrets) expect(dump).not.toContain(secret);
  };
  const denied = stand(() => ({ status: 403, body: "body-marker" }));
  const listFailed = await failure(() => loadS3Documents({ bucket: "secret-bucket", region: "us-east-1", credentials, fetch: denied.fetch, prefix: "secret/prefix/" }));
  expect(listFailed).toMatchObject({ name: "ObjectStorageLoaderError", code: "list_failed", provider: "s3", stage: "list", status: 403 });
  expectClean(listFailed);
  const getFailed = stand((url) => (url.includes("alt=media") ? { status: 404, body: "body-marker" } : { body: gcsPage([["secret/prefix/key.md", 4]]) }));
  const getError = await failure(() => loadGcsDocuments({ bucket: "secret-bucket", accessToken: "fixture-token", fetch: getFailed.fetch, prefix: "secret/prefix/" }));
  expect(getError).toMatchObject({ code: "get_failed", provider: "gcs", stage: "get", status: 404 });
  expectClean(getError);
  const thrown = await failure(() => loadAzureBlobDocuments({ account: "acct", container: "secret-bucket", sasToken: "sv=2023-11-03&sp=rl&sig=fixture", prefix: "secret/prefix/",
    fetch: async (url: string) => { throw new Error(`socket failed for ${url} body-marker`); } }));
  expect(thrown).toMatchObject({ code: "list_failed", provider: "azure-blob", stage: "list" });
  expect(thrown.status).toBeUndefined();
  expectClean(thrown);
  const slow = await failure(() => loadAzureBlobDocuments({ account: "acct", container: "secret-bucket", accessToken: "fixture-token", timeoutMs: 20,
    fetch: () => new Promise(() => undefined) }));
  expect(slow).toMatchObject({ code: "timeout", provider: "azure-blob", stage: "list" });
  expectClean(slow);
  expect(Object.keys(listFailed).sort()).toEqual(["code", "provider", "stage", "status"]);
});

it("getAccessToken is called before every request and its failure is token_unavailable", async () => {
  const { loadGcsDocuments } = await load();
  const tokens: string[] = [];
  let issued = 0;
  const { fetch, calls } = stand((url) => (url.includes("alt=media") ? { body: "x" } : { body: gcsPage([["a.md", 1], ["b.md", 1]]) }));
  await loadGcsDocuments({
    bucket: "my-bucket", fetch,
    getAccessToken: (signal) => { expect(signal).toBeInstanceOf(AbortSignal); tokens.push(`t${++issued}`); return Promise.resolve(`t${issued}`); }
  });
  expect(calls).toHaveLength(3);
  expect(tokens).toEqual(["t1", "t2", "t3"]);
  expect(calls.map((call) => call.headers.authorization)).toEqual(["Bearer t1", "Bearer t2", "Bearer t3"]);
  const refused = stand(() => ({ body: gcsPage([]) }));
  const error = await failure(() => loadGcsDocuments({ bucket: "my-bucket", fetch: refused.fetch, getAccessToken: () => { throw new Error("vault password leaked"); } }));
  expect(error).toMatchObject({ code: "token_unavailable", provider: "gcs", stage: "list" });
  expect(error.message).not.toContain("vault");
  expect(refused.calls).toHaveLength(0);
});

it("skipUnreadable other than true or false throws a TypeError that echoes no value", async () => {
  const { loadObjectStorageDocuments, loadS3Documents } = await load();
  const { client, lists } = memoryClient({ "a.md": "x" });
  for (const value of ["yes", "false", 1, 0, null, {}]) {
    const error = await failure(() => loadObjectStorageDocuments(client, { skipUnreadable: value } as never));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe("loadObjectStorageDocuments: skipUnreadable must be true or false.");
  }
  expect(lists).toHaveLength(0);
  const { fetch, calls } = stand(() => ({ body: s3Page([]) }));
  const viaS3 = await failure(() => loadS3Documents({ bucket: "b", region: "us-east-1", credentials, fetch, skipUnreadable: "secret-value" as never }));
  expect(viaS3).toBeInstanceOf(TypeError);
  expect(viaS3.message).not.toContain("secret-value");
  expect(calls).toHaveLength(0);
  expect(await loadObjectStorageDocuments(memoryClient({ "a.md": "x" }).client, { skipUnreadable: false })).toHaveLength(1);
});

it("an out-of-range limit or a malformed option throws invalid_option", async () => {
  const { loadObjectStorageDocuments, loadS3Documents, loadGcsDocuments, loadAzureBlobDocuments, s3ObjectStorageClient } = await load();
  const { client } = memoryClient({ "a.md": "x" });
  const options: Array<Record<string, unknown>> = [
    { maxObjects: 0 }, { maxObjects: 10_001 }, { maxObjects: 1.5 }, { maxObjectBytes: 0 }, { maxObjectBytes: 33 * 1024 * 1024 },
    { maxTotalBytes: 0 }, { maxChars: -1 }, { maxListPages: 1001 }, { pageSize: 0 }, { pageSize: 1001 }, { prefix: "p".repeat(1025) }, { prefix: 5 },
    { extensions: "md" }, { extensions: ["md"] }, { extensions: ["."] }, { extensions: [`.${"x".repeat(16)}`] }, { extensions: [".md", 7] }, { onSkip: "no" }
  ];
  for (const option of options) {
    const error = await failure(() => loadObjectStorageDocuments(client, option));
    expect(error, JSON.stringify(option)).toMatchObject({ name: "ObjectStorageLoaderError", code: "invalid_option" });
  }
  const fetch = stand(() => ({ body: "" })).fetch;
  const clients: Array<() => unknown> = [
    () => loadS3Documents({ bucket: "Bad_Bucket", region: "us-east-1", credentials, fetch }),
    () => loadS3Documents({ bucket: "", region: "us-east-1", credentials, fetch }),
    () => loadS3Documents({ bucket: "b".repeat(64), region: "us-east-1", credentials, fetch }),
    () => loadS3Documents({ bucket: "b", region: "US EAST", credentials, fetch }),
    () => loadS3Documents({ bucket: "b", region: "us-east-1", fetch } as never),
    () => loadS3Documents({ bucket: "b", region: "us-east-1", credentials, fetch, endpoint: "ftp://host" }),
    () => loadS3Documents({ bucket: "b", region: "us-east-1", credentials, fetch, endpoint: "https://user:pass@host" }),
    () => loadS3Documents({ bucket: "b", region: "us-east-1", credentials, fetch, endpoint: "https://host?x=1" }),
    () => loadS3Documents({ bucket: "b", region: "us-east-1", credentials, fetch, timeoutMs: 120_001 }),
    () => s3ObjectStorageClient({ bucket: "b", region: "us-east-1", credentials, fetch, timeoutMs: 0 }),
    () => loadGcsDocuments({ bucket: "b", fetch } as never),
    () => loadGcsDocuments({ bucket: "b", fetch, accessToken: "t", getAccessToken: () => "t" }),
    () => loadAzureBlobDocuments({ account: "acct", container: "c", fetch, sasToken: "sv=1", accessToken: "t" }),
    () => loadAzureBlobDocuments({ account: "Acct", container: "c", fetch, sasToken: "sv=1" }),
    () => loadAzureBlobDocuments({ account: "acct", container: "c", fetch } as never),
    () => loadObjectStorageDocuments({} as never)
  ];
  for (const [index, run] of clients.entries()) {
    expect(await failure(run), `client case ${index}`).toMatchObject({ name: "ObjectStorageLoaderError", code: "invalid_option" });
  }
});

it("ignores options inherited from an Object.create base", async () => {
  const { loadObjectStorageDocuments, loadS3Documents } = await load();
  const memory = memoryClient({ "a.md": "a", "b.md": "b", "c.txt": "c" });
  const inherited = Object.create({ prefix: "zzz/", maxObjects: 1, extensions: [".md"], skipUnreadable: "nope", pageSize: 7 }) as Record<string, unknown>;
  const docs = await loadObjectStorageDocuments(memory.client, inherited);
  expect(docs).toHaveLength(3);
  expect(memory.lists).toEqual([{ prefix: "", pageSize: 1000 }]);
  const fetch = stand(() => ({ body: s3Page([]) })).fetch;
  const base = { bucket: "b", region: "us-east-1", credentials, fetch };
  expect(await failure(() => loadS3Documents(Object.create(base) as never))).toMatchObject({ code: "invalid_option" });
  const prototype = Object.prototype as unknown as Record<string, unknown>;
  prototype.maxObjects = 1;
  try {
    expect(await loadObjectStorageDocuments(memoryClient({ "a.md": "a", "b.md": "b" }).client)).toHaveLength(2);
  } finally { delete prototype.maxObjects; }
});

it("an aborted signal stops before the next request with aborted", async () => {
  const { loadObjectStorageDocuments, loadGcsDocuments } = await load();
  const preAborted = new AbortController();
  preAborted.abort();
  const first = memoryClient({ "a.md": "a" });
  expect(await failure(() => loadObjectStorageDocuments(first.client, { signal: preAborted.signal }))).toMatchObject({ code: "aborted", provider: "s3" });
  expect(first.lists).toHaveLength(0);
  const controller = new AbortController();
  const second = memoryClient({ "a.md": "a", "b.md": "b" });
  const get = second.client.get;
  second.client.get = async (key: string) => { const bytes = await get(key); controller.abort(); return bytes; };
  expect(await failure(() => loadObjectStorageDocuments(second.client, { signal: controller.signal }))).toMatchObject({ code: "aborted" });
  expect(second.gets).toEqual(["a.md"]);
  const gate = new AbortController();
  const { fetch, calls } = stand(() => { gate.abort(); return { body: gcsPage([["a.md", 1]]) }; });
  expect(await failure(() => loadGcsDocuments({ bucket: "b", accessToken: "fixture-token", fetch, signal: gate.signal }))).toMatchObject({ code: "aborted", provider: "gcs" });
  expect(calls).toHaveLength(1);
});
