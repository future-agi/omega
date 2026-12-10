import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { signAwsRequestV4 } from "@omega/memory";
import { main } from "./sign.ts";

// AWS's own worked example (the Glacier signing page). These are AWS's documented example keys,
// not real ones.
const AWS_EXAMPLE = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
};

test("each option changes the signature the way AWS specifies", async () => {
  const { glacier, neptune, analytics, vectors, body } = await main(AWS_EXAMPLE);

  // method, url, headers, region, service, credentials and now reproduce AWS's published signature.
  assert.equal(glacier.signature, "3ce5b2f2fffac9262b4da9256f8d086b4aaf42eba5f111c21681a65a127b7c2a");
  assert.equal(glacier.amzDate, "20120525T002453Z");
  assert.equal(
    glacier.headers.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20120525/us-east-1/glacier/aws4_request, " +
      "SignedHeaders=host;x-amz-date;x-amz-glacier-version, " +
      "Signature=3ce5b2f2fffac9262b4da9256f8d086b4aaf42eba5f111c21681a65a127b7c2a"
  );

  // The non-default port stays in the signed host header.
  assert.equal(neptune.headers.host, "my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182");
  // A session token is sent and signed; content-type is signed by default.
  assert.equal(neptune.headers["x-amz-security-token"], "token-from-sts");
  assert.equal(neptune.signedHeaders, "content-type;host;x-amz-date;x-amz-security-token");
  assert.ok(neptune.stringToSign.includes("/us-east-1/neptune-db/aws4_request"));
  // The body is hashed into the signature: one changed byte changes it.
  const again = (text: string) => signAwsRequestV4({
    method: "POST",
    url: "https://my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182/openCypher",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: text,
    region: "us-east-1",
    service: "neptune-db",
    credentials: { ...AWS_EXAMPLE, sessionToken: "token-from-sts" },
    now: new Date("2012-05-25T00:24:53.000Z")
  }).signature;
  assert.equal(again(body), neptune.signature);
  assert.notEqual(again(`${body} `), neptune.signature);

  // extraSignedHeaders adds a header to SignedHeaders; without it the header is sent but not signed.
  assert.equal(analytics.signedHeaders, "content-type;graphidentifier;host;x-amz-date");
  assert.equal(analytics.headers.graphIdentifier, "g-0123456789");
  const unnamed = signAwsRequestV4({
    method: "POST",
    url: "https://g-0123456789.us-east-2.neptune-graph.amazonaws.com/queries",
    headers: { graphIdentifier: "g-0123456789", "content-type": "application/json" },
    body: "{}",
    region: "us-east-2",
    service: "neptune-graph",
    credentials: AWS_EXAMPLE
  });
  assert.equal(unnamed.signedHeaders, "content-type;host;x-amz-date");
  assert.equal(unnamed.headers.graphIdentifier, "g-0123456789");

  // contentSha256Header sends and signs the payload hash.
  const hash = createHash("sha256").update("{}").digest("hex");
  assert.equal(vectors.headers["x-amz-content-sha256"], hash);
  assert.equal(vectors.signedHeaders, "host;x-amz-content-sha256;x-amz-date");
  // Without now, the signing time is the current time.
  assert.match(vectors.amzDate, /^\d{8}T\d{6}Z$/);
  assert.ok(Number(vectors.amzDate.slice(0, 4)) >= 2026);
});

test("a host header you pass is replaced by the URL's host", () => {
  const signed = signAwsRequestV4({
    method: "GET",
    url: "https://real.example.com/path",
    headers: { Host: "spoofed.example.com" },
    region: "us-east-1",
    service: "execute-api",
    credentials: AWS_EXAMPLE,
    now: new Date("2026-09-25T00:00:00.000Z")
  });
  assert.equal(signed.headers.host, "real.example.com");
  assert.equal("Host" in signed.headers, false);
});
