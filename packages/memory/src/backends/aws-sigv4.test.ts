import { describe, expect, it } from "vitest";

import {
  AWS_EMPTY_PAYLOAD_SHA256,
  awsAmzDate,
  awsCanonicalQuery,
  awsCredentialsFromEnvironment,
  awsUriEncode,
  signAwsRequestV4
} from "./aws-sigv4.js";

/**
 * THE ONLY PIECE OF THIS TRANCHE WHOSE CORRECTNESS DOES NOT REST ON A FAKE AGREEING WITH ITSELF.
 *
 * Every SaaS driver here is proven against a transport this repository also wrote, so its request
 * shapes stay ASSUMED until someone with credentials runs the live smoke. The signer is different:
 * AWS publishes worked examples that carry the expected signature hex, so this file compares
 * against an EXTERNAL, PUBLISHED answer. If the signing chain is wrong by one byte these go red.
 */

describe("signAwsRequestV4 against AWS's published Glacier worked example", () => {
  // https://docs.aws.amazon.com/amazonglacier/latest/dev/amazon-glacier-signing-requests.html
  // Note the secret: `.../K7MDENG/bPxRfi...` with a SLASH. The near-identical IAM example below
  // uses `+bPxRfi` with a PLUS; swapping them silently produces a wrong signature.
  const CREDENTIALS = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
  };
  const signed = signAwsRequestV4({
    method: "PUT",
    url: "https://glacier.us-east-1.amazonaws.com/-/vaults/examplevault",
    headers: { "x-amz-glacier-version": "2012-06-01" },
    region: "us-east-1",
    service: "glacier",
    credentials: CREDENTIALS,
    now: new Date("2012-05-25T00:24:53.000Z")
  });

  it("reproduces the documented canonical request character for character", () => {
    expect(signed.canonicalRequest).toBe(
      [
        "PUT",
        "/-/vaults/examplevault",
        "",
        "host:glacier.us-east-1.amazonaws.com",
        "x-amz-date:20120525T002453Z",
        "x-amz-glacier-version:2012-06-01",
        "",
        "host;x-amz-date;x-amz-glacier-version",
        AWS_EMPTY_PAYLOAD_SHA256
      ].join("\n")
    );
  });

  it("reproduces the documented string to sign", () => {
    expect(signed.stringToSign).toBe(
      [
        "AWS4-HMAC-SHA256",
        "20120525T002453Z",
        "20120525/us-east-1/glacier/aws4_request",
        "5f1da1a2d0feb614dd03d71e87928b8e449ac87614479332aced3a701f916743"
      ].join("\n")
    );
  });

  it("reproduces the documented signature — the external answer this whole module exists to match", () => {
    expect(signed.signature).toBe("3ce5b2f2fffac9262b4da9256f8d086b4aaf42eba5f111c21681a65a127b7c2a");
  });

  it("emits the Authorization header with the documented spacing (no comma after the algorithm)", () => {
    expect(signed.headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20120525/us-east-1/glacier/aws4_request, " +
        "SignedHeaders=host;x-amz-date;x-amz-glacier-version, " +
        "Signature=3ce5b2f2fffac9262b4da9256f8d086b4aaf42eba5f111c21681a65a127b7c2a"
    );
  });
});

describe("signAwsRequestV4 against the IAM ListUsers example", () => {
  // The page that carried this vector has been retired and now redirects to the IAM signing guide,
  // so its provenance is a search index rather than a live document — stated rather than implied.
  // It is kept because it exercises what Glacier does not: a query string and a signed content-type.
  it("reproduces the signature for a GET with a query string and a content-type header", () => {
    const signed = signAwsRequestV4({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      region: "us-east-1",
      service: "iam",
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      now: new Date("2015-08-30T12:36:00.000Z")
    });
    expect(signed.signedHeaders).toBe("content-type;host;x-amz-date");
    expect(signed.signature).toBe("5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
  });
});

describe("the signing surface the drivers depend on", () => {
  const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };

  it("hashes a real body rather than the empty-payload constant", () => {
    const withBody = signAwsRequestV4({
      method: "POST",
      url: "https://s3vectors.us-east-1.api.aws/PutVectors",
      headers: { "content-type": "application/json" },
      body: '{"indexName":"omega"}',
      region: "us-east-1",
      service: "s3vectors",
      credentials: CREDENTIALS,
      now: new Date("2026-08-12T00:00:00.000Z")
    });
    expect(withBody.canonicalRequest.endsWith(AWS_EMPTY_PAYLOAD_SHA256)).toBe(false);
    // Same request, one byte of body different -> a different signature. A signer that ignored the
    // body would pass every other test in this file.
    const nudged = signAwsRequestV4({
      method: "POST",
      url: "https://s3vectors.us-east-1.api.aws/PutVectors",
      headers: { "content-type": "application/json" },
      body: '{"indexName":"omegb"}',
      region: "us-east-1",
      service: "s3vectors",
      credentials: CREDENTIALS,
      now: new Date("2026-08-12T00:00:00.000Z")
    });
    expect(nudged.signature).not.toBe(withBody.signature);
  });

  it("keeps a non-default port in the host header — Neptune's :8182 endpoint depends on it", () => {
    const signed = signAwsRequestV4({
      method: "POST",
      url: "https://my-cluster.us-east-1.neptune.amazonaws.com:8182/openCypher",
      region: "us-east-1",
      service: "neptune-db",
      credentials: CREDENTIALS,
      now: new Date("2026-08-12T00:00:00.000Z")
    });
    expect(signed.headers.host).toBe("my-cluster.us-east-1.neptune.amazonaws.com:8182");
    expect(signed.canonicalRequest).toContain("host:my-cluster.us-east-1.neptune.amazonaws.com:8182");
  });

  it("signs a session token when one is present, and omits the header when it is not", () => {
    const withToken = signAwsRequestV4({
      method: "POST",
      url: "https://s3vectors.us-east-1.api.aws/ListVectors",
      region: "us-east-1",
      service: "s3vectors",
      credentials: { ...CREDENTIALS, sessionToken: "SESSION" },
      now: new Date("2026-08-12T00:00:00.000Z")
    });
    expect(withToken.signedHeaders).toBe("host;x-amz-date;x-amz-security-token");
    expect(withToken.headers["x-amz-security-token"]).toBe("SESSION");
    const without = signAwsRequestV4({
      method: "POST",
      url: "https://s3vectors.us-east-1.api.aws/ListVectors",
      region: "us-east-1",
      service: "s3vectors",
      credentials: CREDENTIALS,
      now: new Date("2026-08-12T00:00:00.000Z")
    });
    expect(without.signedHeaders).toBe("host;x-amz-date");
  });

  it("signs an extra header on request — the lever Neptune Analytics' graphIdentifier needs", () => {
    const signed = signAwsRequestV4({
      method: "POST",
      url: "https://g-0123456789.us-east-2.neptune-graph.amazonaws.com/queries",
      headers: { graphIdentifier: "g-0123456789", "content-type": "application/json" },
      region: "us-east-2",
      service: "neptune-graph",
      credentials: CREDENTIALS,
      extraSignedHeaders: ["graphIdentifier"],
      now: new Date("2026-08-12T00:00:00.000Z")
    });
    expect(signed.signedHeaders).toBe("content-type;graphidentifier;host;x-amz-date");
  });

  it("adds x-amz-content-sha256 only when asked, and signs it as the payload hash", () => {
    const signed = signAwsRequestV4({
      method: "POST",
      url: "https://s3vectors.us-east-1.api.aws/PutVectors",
      body: "{}",
      region: "us-east-1",
      service: "s3vectors",
      credentials: CREDENTIALS,
      contentSha256Header: true,
      now: new Date("2026-08-12T00:00:00.000Z")
    });
    expect(signed.signedHeaders).toBe("host;x-amz-content-sha256;x-amz-date");
    expect(signed.headers["x-amz-content-sha256"]).toBe(signed.canonicalRequest.split("\n").pop());
  });
});

describe("the canonical primitives", () => {
  it("percent-encodes with UPPERCASE hex and does not spare the characters encodeURIComponent spares", () => {
    expect(awsUriEncode("a b")).toBe("a%20b");
    expect(awsUriEncode("a!'()*b")).toBe("a%21%27%28%29%2Ab");
    expect(awsUriEncode("-._~")).toBe("-._~");
    expect(awsUriEncode("/a/b")).toBe("%2Fa%2Fb");
    expect(awsUriEncode("/a/b", false)).toBe("/a/b");
  });

  it("sorts the canonical query AFTER encoding, and keeps a valueless parameter's =", () => {
    expect(awsCanonicalQuery("?b=2&a=1")).toBe("a=1&b=2");
    expect(awsCanonicalQuery("?flag")).toBe("flag=");
    expect(awsCanonicalQuery("")).toBe("");
    // Repeated keys sort by value once the names tie — the shape S3 Vectors' paging never emits but
    // Databricks' repeated `primary_keys` would.
    expect(awsCanonicalQuery("?k=b&k=a")).toBe("k=a&k=b");
  });

  it("formats the amz date with no separators and no milliseconds", () => {
    expect(awsAmzDate(new Date("2026-08-12T13:45:07.913Z"))).toBe("20260812T134507Z");
  });
});

describe("awsCredentialsFromEnvironment", () => {
  it("returns nothing when either half is absent, so a live smoke skips instead of half-signing", () => {
    expect(awsCredentialsFromEnvironment({})).toBeUndefined();
    expect(awsCredentialsFromEnvironment({ AWS_ACCESS_KEY_ID: "k" })).toBeUndefined();
    expect(awsCredentialsFromEnvironment({ AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "s" })).toBeUndefined();
  });

  it("carries a session token through only when it is non-empty", () => {
    expect(awsCredentialsFromEnvironment({ AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s" })).toEqual({
      accessKeyId: "k",
      secretAccessKey: "s"
    });
    expect(awsCredentialsFromEnvironment({ AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s", AWS_SESSION_TOKEN: "t" })).toEqual({
      accessKeyId: "k",
      secretAccessKey: "s",
      sessionToken: "t"
    });
  });
});
