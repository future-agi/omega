// ArtifactS3Config, against a stand-in S3 service that checks every request's SigV4 signature:
// endpoint, bucket and prefix make the object's path; region, the keys, the session token and `now`
// are signed into every request; maxContentBytes caps puts and reads; fetch sends every request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ArtifactFsError, createS3ArtifactFs, type ArtifactS3Config } from "@omega/core";
import { main as output } from "./bucket-output.ts";
import { main } from "./bucket.ts";
import { STAND_IN_S3, startStandInS3 } from "./s3-stand-in.ts";

const code = (error: unknown) => (error as ArtifactFsError).code;
const keys = { accessKeyId: STAND_IN_S3.accessKeyId, secretAccessKey: STAND_IN_S3.secretAccessKey };

async function standIn(t: { after: (fn: () => Promise<void>) => void }, options = {}) {
  const s3 = await startStandInS3(options);
  t.after(s3.stop);
  const store = (config: Partial<ArtifactS3Config> = {}) =>
    createS3ArtifactFs({ endpoint: s3.url, bucket: STAND_IN_S3.bucket, region: STAND_IN_S3.region, ...keys, ...config });
  return { s3, store };
}

test("the example: a signed put, a read, a conditional put of the same bytes, the cap and a listing", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, received, objects } = await output();
  assert.deepEqual(lines, [
    "root: s3://omega-artifacts/runs/2026-09",
    "put: s3://omega-artifacts/runs/2026-09/44/44721228436d3ed5e5e98936d01b84cc491459ef07e6b4e3aed276814b118125",
    "get: Deploy at 09:00.",
    "put again: the same ref",
    "put 2048 bytes: content_too_large",
    "list: 1 object"
  ]);
  assert.deepEqual(received.map((request) => `${request.method} ${request.status}`), ["PUT 200", "GET 200", "PUT 412", "GET 200", "GET 200"]);
  assert.ok(received.every((request) => request.headers["x-amz-security-token"] === STAND_IN_S3.sessionToken));
  assert.equal(received[0]!.headers["if-none-match"], "*", "a put never overwrites");
  assert.deepEqual([...objects.keys()], ["runs/2026-09/44/44721228436d3ed5e5e98936d01b84cc491459ef07e6b4e3aed276814b118125"]);
});

test("the example with no S3_* variables: blank keys throw invalid_config before any request", async (t) => {
  const { s3 } = await standIn(t);
  const saved = { id: process.env.S3_ACCESS_KEY_ID, secret: process.env.S3_SECRET_ACCESS_KEY };
  delete process.env.S3_ACCESS_KEY_ID;
  delete process.env.S3_SECRET_ACCESS_KEY;
  t.after(() => {
    if (saved.id !== undefined) process.env.S3_ACCESS_KEY_ID = saved.id;
    if (saved.secret !== undefined) process.env.S3_SECRET_ACCESS_KEY = saved.secret;
  });
  await assert.rejects(main(s3.url), (error: unknown) => code(error) === "invalid_config");
  assert.equal(s3.received.length, 0);
});

test("endpoint: path-style requests to <endpoint>/<bucket>/<key>; http(s) only; a blank one is invalid_config", async (t) => {
  const { s3, store } = await standIn(t);
  await store().put("a", { kind: "text" });
  assert.match(s3.received.at(-1)!.path, /^\/omega-artifacts\/artifacts\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
  assert.throws(() => store({ endpoint: "ftp://127.0.0.1" }), (error: ArtifactFsError) => error.code === "invalid_config");
  assert.throws(() => store({ endpoint: "  " }), (error: ArtifactFsError) => error.code === "invalid_config");
  assert.throws(() => store({ endpoint: "not a url" }), TypeError, "a string that is not a URL throws URL's TypeError");
});

test("bucket: a bucket the service does not have fails puts, and reads say not_found", async (t) => {
  const { store } = await standIn(t);
  const good = store();
  const ref = await good.put("kept", { kind: "text" });
  const wrong = store({ bucket: "omega-artifact" });
  await assert.rejects(wrong.put("kept", { kind: "text" }), (error: ArtifactFsError) => error.code === "remote_error" && /404/.test(error.message));
  await assert.rejects(wrong.get(ref), (error: ArtifactFsError) => error.code === "not_found");
  assert.equal(await wrong.has(ref), false);
  assert.equal((await wrong.verify(ref)).status, "missing");
  assert.throws(() => store({ bucket: " " }), (error: ArtifactFsError) => error.code === "invalid_config");
});

test("region: signed into every request, us-east-1 when omitted; a region the service does not expect fails", async (t) => {
  const { s3, store } = await standIn(t);
  const unset = createS3ArtifactFs({ endpoint: s3.url, bucket: STAND_IN_S3.bucket, ...keys });
  await assert.rejects(unset.put("a", { kind: "text" }), (error: ArtifactFsError) => error.code === "remote_error");
  assert.match(String(s3.received.at(-1)!.headers.authorization), /\/us-east-1\/s3\/aws4_request/);
  assert.equal(s3.received.at(-1)!.error, "AuthorizationHeaderMalformed");
  await store().put("a", { kind: "text" });
  assert.match(String(s3.received.at(-1)!.headers.authorization), /\/eu-west-1\/s3\/aws4_request/);
});

test("prefix: artifacts/ when omitted, trimmed of slashes, the bucket's root when empty; list reads only its own keys", async (t) => {
  const { s3, store } = await standIn(t);
  const bare = await store().put("a", { kind: "text" });
  const rooted = store({ prefix: "" });
  const atRoot = await rooted.put("b", { kind: "text" });
  const nested = store({ prefix: "//runs/x//" });
  await nested.put("c", { kind: "text" });
  const names = [...s3.objects.keys()].map((key) => key.replace(/[0-9a-f]{2}\/[0-9a-f]{64}$/, "<2>/<sha256>"));
  assert.deepEqual(names, [
    "artifacts/<2>/<sha256>",
    "<2>/<sha256>",
    "runs/x/<2>/<sha256>"
  ]);
  assert.equal(store().root, "s3://omega-artifacts/artifacts");
  assert.equal(rooted.root, "s3://omega-artifacts");
  assert.equal(bare.uri?.startsWith("s3://omega-artifacts/artifacts/"), true);
  assert.equal(atRoot.uri?.startsWith("s3://omega-artifacts/"), true);
  s3.objects.set("artifacts/readme.txt", Buffer.from("not an artifact"));
  assert.deepEqual((await store().list()).map((entry) => entry.sha256), [bare.sha256]);
  assert.equal((await nested.list()).length, 1);
});

test("accessKeyId and secretAccessKey: required, signed into every request; a wrong secret fails every call", async (t) => {
  const { s3, store } = await standIn(t);
  const ref = await store().put("a", { kind: "text" });
  const wrong = store({ secretAccessKey: "not-the-secret" });
  await assert.rejects(wrong.get(ref), (error: ArtifactFsError) => error.code === "remote_error" && /403/.test(error.message));
  assert.equal(s3.received.at(-1)!.error, "SignatureDoesNotMatch");
  await assert.rejects(store({ accessKeyId: "someone-else" }).has(ref), (error: ArtifactFsError) => error.code === "remote_error");
  assert.equal(s3.received.at(-1)!.error, "InvalidAccessKeyId");
  for (const blank of [{ accessKeyId: " " }, { secretAccessKey: "" }]) {
    assert.throws(() => store(blank), (error: ArtifactFsError) => error.code === "invalid_config");
  }
});

test("sessionToken: sent and signed as x-amz-security-token; a blank one is no token", async (t) => {
  const { s3, store } = await standIn(t, { sessionToken: STAND_IN_S3.sessionToken });
  await store({ sessionToken: STAND_IN_S3.sessionToken }).put("a", { kind: "text" });
  assert.equal(s3.received.at(-1)!.status, 200);
  assert.match(String(s3.received.at(-1)!.headers.authorization), /SignedHeaders=[^,]*x-amz-security-token/);
  await assert.rejects(store({ sessionToken: "  " }).put("b", { kind: "text" }), (error: ArtifactFsError) => error.code === "remote_error");
  assert.equal(s3.received.at(-1)!.headers["x-amz-security-token"], undefined);
  assert.equal(s3.received.at(-1)!.error, "InvalidToken");
});

test("maxContentBytes: a bigger put sends nothing; a bigger object fails get but not verify; 0 is invalid_config", async (t) => {
  const { s3, store } = await standIn(t);
  const capped = store({ maxContentBytes: 1_024 });
  const before = s3.received.length;
  await assert.rejects(capped.put("x".repeat(2_048), { kind: "text" }), (error: ArtifactFsError) => error.code === "content_too_large");
  assert.equal(s3.received.length, before, "no request was sent");
  const big = await store().put("x".repeat(2_048), { kind: "text" });
  await assert.rejects(capped.get(big), (error: ArtifactFsError) => error.code === "content_too_large");
  assert.equal((await capped.verify(big)).status, "verified", "verify reads the whole object");
  assert.equal((await store().get(big)).length, 2_048, "the default cap is 512 MiB");
  for (const maxContentBytes of [0, -1, Number.NaN]) {
    assert.throws(() => store({ maxContentBytes }), (error: ArtifactFsError) => error.code === "invalid_config");
  }
});

test("fetch: every request goes through it; one that is not a function is invalid_config", async (t) => {
  const { store } = await standIn(t);
  const seen: string[] = [];
  const recorded = store({
    fetch: (input, init) => {
      seen.push(`${init?.method} ${new URL(String(input)).pathname.split("/").length}`);
      return fetch(input, init);
    }
  });
  const ref = await recorded.put("a", { kind: "text" });
  await recorded.has(ref);
  await recorded.getText(ref);
  assert.deepEqual(seen.map((each) => each.split(" ")[0]), ["PUT", "HEAD", "GET"]);
  assert.throws(() => store({ fetch: "fetch" as unknown as NonNullable<ArtifactS3Config["fetch"]> }), (error: ArtifactFsError) => error.code === "invalid_config");
});

test("now: the time signed into x-amz-date and the scope; the same time signs the same request the same way", async (t) => {
  const { s3, store } = await standIn(t);
  const ref = await store().put("a", { kind: "text" });
  const skewed = store({ now: () => new Date("2026-01-01T00:00:00.000Z") });
  await assert.rejects(skewed.has(ref), (error: ArtifactFsError) => error.code === "remote_error");
  assert.equal(s3.received.at(-1)!.headers["x-amz-date"], "20260101T000000Z");
  assert.equal(s3.received.at(-1)!.error, "RequestTimeTooSkewed");
  const at = new Date();
  const one = store({ now: () => at });
  const two = store({ now: () => at });
  await one.has(ref);
  await two.has(ref);
  const [first, second] = s3.received.slice(-2);
  assert.equal(first!.headers.authorization, second!.headers.authorization);
  assert.equal(second!.status, 200);
});

test("a put never overwrites: on 412 the store checks the object there, and different bytes throw integrity_failed", async (t) => {
  const { s3, store } = await standIn(t);
  const ref = await store().put("original", { kind: "text" });
  const key = `artifacts/${ref.sha256!.slice(0, 2)}/${ref.sha256}`;
  s3.objects.set(key, Buffer.from("tampered"));
  await assert.rejects(store().put("original", { kind: "text" }), (error: ArtifactFsError) => error.code === "integrity_failed");
  assert.equal(s3.objects.get(key)?.toString(), "tampered", "the object was not overwritten");
  await assert.rejects(store().get(ref), (error: ArtifactFsError) => error.code === "integrity_failed");
});
