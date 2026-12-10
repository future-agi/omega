import { createHash, createHmac } from "node:crypto";

/**
 * AWS SIGNATURE VERSION 4, HAND-ROLLED OVER `node:crypto` — the shared signing leg for every AWS
 * data-plane driver in this package (Neptune Database, Neptune Analytics, S3 Vectors). Zero
 * dependencies on purpose: pulling `@aws-sdk/*` for four HMACs would add a transitive tree larger
 * than this entire package to sign three fixed-shape requests, and the signing algorithm is a
 * PUBLISHED SPECIFICATION with a PUBLISHED TEST VECTOR — which is the only reason hand-rolling
 * crypto-adjacent code is defensible here. `aws-sigv4.test.ts` reproduces AWS's own worked example
 * byte for byte (canonical request, string to sign, and the final signature hex), so this module is
 * the one piece of the SaaS tranche whose correctness does NOT rest on a fake transport agreeing
 * with itself.
 *
 * Specification: https://docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html
 * Test vector:   https://docs.aws.amazon.com/amazonglacier/latest/dev/amazon-glacier-signing-requests.html
 *
 * ## What is deliberately NOT implemented
 *
 *  - **Query-string ("presigned URL") signing.** Every caller here signs headers.
 *  - **`UNSIGNED-PAYLOAD` and chunked/streaming signatures.** Every body here is a small in-memory
 *    JSON or form document, so the payload hash is always the real SHA-256.
 *  - **The double-URI-encoding rule** that the retired `sigv4-create-canonical-request` page
 *    described for non-S3 services. The current specification page does not state it, and it is
 *    unobservable for every path this package signs (`/openCypher`, `/queries`, `/PutVectors` — all
 *    fixed ASCII with no reserved characters), so encoding once is both correct here and honest
 *    about what was verifiable. A caller signing a path with reserved characters must not assume
 *    this module handles it.
 */

/** Long-lived or STS credentials. `sessionToken` is present only for STS/role credentials. */
export interface AwsCredentials {
  /** The access key id, sent in the `Credential` part of the `Authorization` header. */
  readonly accessKeyId: string;
  /** The secret access key. It derives the signing key and is never sent. */
  readonly secretAccessKey: string;
  /** The session token of temporary (STS or role) credentials, sent as `x-amz-security-token`. */
  readonly sessionToken?: string;
}

/** One request to sign with AWS Signature Version 4. */
export interface AwsSigV4Options {
  /** HTTP method of the request, such as `GET` or `POST`. It is part of the signed canonical request. */
  readonly method: string;
  /** Absolute URL. The port is kept in the `host` header when it is not the scheme default, which
   * Neptune's `:8182` endpoint depends on. */
  readonly url: string;
  /** Headers to send. `host`, `x-amz-date` and `x-amz-security-token` are supplied by this module;
   * anything else here is sent as given. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The exact request body, or `""` for none. Pass the same string the transport sends: a
   * re-serialized body has a different hash, and the server rejects the signature. */
  readonly body?: string;
  /** AWS region of the endpoint, such as `us-east-1`. It is part of the credential scope. */
  readonly region: string;
  /** The SigV4 service name, such as `neptune-db`, `neptune-graph` or `s3vectors`. This is not the host name. */
  readonly service: string;
  /** Access key, secret key and, for temporary credentials, the session token used to sign. */
  readonly credentials: AwsCredentials;
  /** Signing time. Defaults to the current time; set it to reproduce a known signature. */
  readonly now?: Date;
  /** Header names to sign in addition to the default set (`host`, every `x-amz-*` header, and
   * `content-type` when present). Signing a header the service does not require is safe, because
   * the server recomputes from `SignedHeaders`; use it for service-specific headers such as Neptune
   * Analytics' `graphIdentifier`. */
  readonly extraSignedHeaders?: readonly string[];
  /** Send and sign the `x-amz-content-sha256` header. Amazon S3 requires it; it is off unless set,
   * and each driver decides whether to send it.
   *
   * @default false */
  readonly contentSha256Header?: boolean;
}

const ALGORITHM = "AWS4-HMAC-SHA256";
const TERMINATOR = "aws4_request";
/** SHA-256 of the empty string — the documented hashed payload for a request with no body. */
export const AWS_EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

/**
 * AWS's own `UriEncode`, written out rather than delegated: the specification warns that platform
 * encoders differ, and `encodeURIComponent` differs in exactly the places that matter — it leaves
 * `!'()*` unescaped and emits lowercase hex. Unreserved set is `A-Za-z0-9-._~`; everything else is
 * percent-encoded with UPPERCASE hex; a space is `%20`, never `+`.
 */
export function awsUriEncode(value: string, encodeSlash = true): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const char = String.fromCharCode(byte);
    if ((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39) || char === "-" || char === "." || char === "_" || char === "~") {
      out += char;
    } else if (char === "/" && !encodeSlash) {
      out += char;
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/** `20120525T002453Z` — ISO-8601 basic, UTC, no milliseconds and no separators. */
export function awsAmzDate(now: Date): string {
  return `${now.toISOString().replace(/[-:]/g, "").split(".")[0]}Z`;
}

/** The `YYYYMMDD` half of the credential scope. */
export function awsDateStamp(amzDate: string): string {
  return amzDate.slice(0, 8);
}

/** Header values are trimmed, and internal whitespace runs collapse to a single space. */
function canonicalHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** Canonical request text, semicolon-separated signed header names and supplied payload hash for SigV4. */
export interface AwsCanonicalRequest {
  readonly canonicalRequest: string;
  readonly signedHeaders: string;
  readonly payloadHash: string;
}

/** Build the canonical request: six `\n`-joined fields, with the header block carrying its own
 * trailing newline (so a blank line sits between it and `SignedHeaders`). */
export function awsCanonicalRequest(
  method: string,
  path: string,
  query: string,
  headers: Readonly<Record<string, string>>,
  payloadHash: string
): AwsCanonicalRequest {
  const names = Object.keys(headers)
    .map((name) => name.toLowerCase())
    .sort();
  const lowered: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    setOwn(lowered, name.toLowerCase(), canonicalHeaderValue(value)); // no inherited setter drops a header
  }
  const canonicalHeaders = names.map((name) => `${name}:${lowered[name] ?? ""}\n`).join("");
  const signedHeaders = names.join(";");
  return {
    canonicalRequest: [method.toUpperCase(), path, query, canonicalHeaders, signedHeaders, payloadHash].join("\n"),
    signedHeaders,
    payloadHash
  };
}

/** The canonical query string: each name and value encoded INDIVIDUALLY, then sorted — the
 * specification is explicit that "the sorting occurs after encoding". A valueless parameter keeps
 * its `=` with an empty value. */
export function awsCanonicalQuery(search: string): string {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw.length === 0) {
    return "";
  }
  const pairs: [string, string][] = [];
  for (const part of raw.split("&")) {
    if (part.length === 0) {
      continue;
    }
    const index = part.indexOf("=");
    const name = index === -1 ? part : part.slice(0, index);
    const value = index === -1 ? "" : part.slice(index + 1);
    pairs.push([awsUriEncode(decodeURIComponent(name)), awsUriEncode(decodeURIComponent(value))]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([name, value]) => `${name}=${value}`).join("&");
}

/** `kSigning = HMAC(HMAC(HMAC(HMAC("AWS4"+secret, date), region), service), "aws4_request")`. */
export function awsSigningKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service), TERMINATOR);
}

/** The four `\n`-joined lines, with NO trailing newline. */
export function awsStringToSign(amzDate: string, scope: string, canonicalRequest: string): string {
  return [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
}

/** SigV4 headers to send and signing intermediates; includes Authorization and is not a redacted log shape. */
export interface AwsSignedRequest {
  /** Every header to send, the `Authorization` header included. */
  readonly headers: Record<string, string>;
  readonly signature: string;
  readonly signedHeaders: string;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly amzDate: string;
}

/**
 * Sign a request and return the complete header set to send.
 *
 * The default signed-header set is `host`, every `x-amz-*` header, and `content-type` when present
 * — which is what the specification requires ("only the host and any x-amz-* headers are required",
 * plus content-type when it is sent) and what reproduces AWS's published examples exactly.
 */
export function signAwsRequestV4(options: AwsSigV4Options): AwsSignedRequest {
  const url = new URL(options.url);
  const now = options.now ?? new Date();
  const amzDate = awsAmzDate(now);
  const dateStamp = awsDateStamp(amzDate);
  const body = options.body ?? "";
  const payloadHash = body.length === 0 ? AWS_EMPTY_PAYLOAD_SHA256 : sha256Hex(body);

  // Every header that will be SENT. `host` is derived from the URL (port included when it is not
  // the scheme default, which Neptune's :8182 endpoint needs).
  const sent: Record<string, string> = { ...(options.headers ?? {}) };
  for (const name of Object.keys(sent)) {
    if (name.toLowerCase() === "host") {
      delete sent[name];
    }
  }
  setOwn(sent, "host", url.host);
  setOwn(sent, "x-amz-date", amzDate);
  if (options.credentials.sessionToken !== undefined) {
    setOwn(sent, "x-amz-security-token", options.credentials.sessionToken);
  }
  if (options.contentSha256Header === true) {
    setOwn(sent, "x-amz-content-sha256", payloadHash);
  }

  const extra = new Set((options.extraSignedHeaders ?? []).map((name) => name.toLowerCase()));
  const toSign: Record<string, string> = {};
  for (const [name, value] of Object.entries(sent)) {
    const lower = name.toLowerCase();
    if (lower === "host" || lower.startsWith("x-amz-") || lower === "content-type" || extra.has(lower)) {
      setOwn(toSign, lower, value);
    }
  }

  const canonicalPath = url.pathname.length === 0 ? "/" : awsUriEncode(decodeURIComponent(url.pathname), false);
  const canonical = awsCanonicalRequest(options.method, canonicalPath, awsCanonicalQuery(url.search), toSign, payloadHash);
  const scope = `${dateStamp}/${options.region}/${options.service}/${TERMINATOR}`;
  const stringToSign = awsStringToSign(amzDate, scope, canonical.canonicalRequest);
  const signature = hmac(awsSigningKey(options.credentials.secretAccessKey, dateStamp, options.region, options.service), stringToSign).toString("hex");

  return {
    // "There is no comma between the algorithm and Credential. However, the other elements must be
    // separated by commas." — the specification, quoted because the spacing is load-bearing.
    headers: {
      ...sent,
      authorization: `${ALGORITHM} Credential=${options.credentials.accessKeyId}/${scope}, SignedHeaders=${canonical.signedHeaders}, Signature=${signature}`
    },
    signature,
    signedHeaders: canonical.signedHeaders,
    canonicalRequest: canonical.canonicalRequest,
    stringToSign,
    amzDate
  };
}

/** Read credentials from the ambient environment, or `undefined` when they are absent. Used ONLY by
 * the live smokes, which skip visibly when this returns nothing — no driver reads the environment
 * on its own, because a store that silently picks up an ambient identity is how the wrong account
 * gets written to. */
export function awsCredentialsFromEnvironment(env: NodeJS.ProcessEnv = process.env): AwsCredentials | undefined {
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (accessKeyId === undefined || accessKeyId.length === 0 || secretAccessKey === undefined || secretAccessKey.length === 0) {
    return undefined;
  }
  return {
    accessKeyId,
    secretAccessKey,
    ...(env.AWS_SESSION_TOKEN !== undefined && env.AWS_SESSION_TOKEN.length > 0 ? { sessionToken: env.AWS_SESSION_TOKEN } : {})
  };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { setOwn } from "../internal/own-fields.js";
