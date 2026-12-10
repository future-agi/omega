/**
 * A recording stand-in for the Bedrock runtime endpoint: answers Converse with JSON and
 * ConverseStream with AWS event-stream frames, and records every request it receives.
 *
 * It checks each SigV4 signature itself, from the method, URL, headers and body exactly as `fetch`
 * received them, with its own canonical-request code ({@link verifyAwsSigV4}, which shares nothing
 * with the provider's signer). `aws-sigv4.test.ts` runs both the signer and this check over AWS's
 * published test suite, so each is anchored to AWS's values, and this fake proves the provider signs
 * what it sends. A request whose signature does not match is answered 403, as Bedrock would.
 */

import { createHash, createHmac } from "node:crypto";
import { encodeAwsEventStreamMessage } from "../src/aws-event-stream.js";
import type { AwsCredentials } from "@omega/memory/backends";

export type FakeEvent =
  | { readonly type: string; readonly event: Record<string, unknown> }
  | { readonly exception: string; readonly message: string };

export type FakeReply =
  | { readonly json: Record<string, unknown>; readonly status?: number; readonly errorType?: string }
  | { readonly events: readonly FakeEvent[] };

export interface RecordedBedrockRequest {
  readonly url: string;
  readonly operation: "converse" | "converse-stream";
  /** The model id, decoded from the path. */
  readonly modelId: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
  /** `sigv4` when the signature checked out, `bearer` for an API key. */
  readonly auth: "sigv4" | "bearer";
  readonly signedHeaders: readonly string[];
}

export interface BedrockConverseFake {
  readonly fetch: typeof fetch;
  readonly requests: RecordedBedrockRequest[];
}

export function createBedrockConverseFake(options: {
  readonly replies: readonly FakeReply[];
  /** The credentials signatures must verify against; omit to accept only bearer tokens. */
  readonly credentials?: AwsCredentials;
  readonly bearerToken?: string;
  readonly region?: string;
}): BedrockConverseFake {
  const requests: RecordedBedrockRequest[] = [];
  const replies = [...options.replies];
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = typeof init?.body === "string" ? init.body : "";
    const match = /^https:\/\/[^/]+\/model\/([^/]+)\/(converse|converse-stream)$/.exec(url);
    if (match === null || init?.method !== "POST") return new Response(`unexpected ${init?.method} ${url}`, { status: 404 });
    let auth: RecordedBedrockRequest["auth"];
    let signedHeaders: readonly string[] = [];
    if (headers.authorization?.startsWith("Bearer ")) {
      if (headers.authorization !== `Bearer ${options.bearerToken}`) return denied("The bearer token is not valid.");
      auth = "bearer";
    } else {
      const { credentials } = options;
      if (credentials === undefined) return denied("This fake only accepts bearer tokens.");
      const verdict = verifyAwsSigV4(
        { method: init.method, url, headers: Object.entries(headers), body },
        { credentials, region: options.region ?? "us-east-1", service: "bedrock" }
      );
      if (!verdict.ok) return denied(verdict.reason);
      if (credentials.sessionToken !== undefined && !(verdict.signedHeaders.includes("x-amz-security-token")
        && headers["x-amz-security-token"] === credentials.sessionToken)) {
        return denied("The security token included in the request is invalid.");
      }
      auth = "sigv4";
      signedHeaders = verdict.signedHeaders;
    }
    requests.push({
      url,
      operation: match[2] as RecordedBedrockRequest["operation"],
      modelId: decodeURIComponent(match[1]!),
      headers,
      body: JSON.parse(body) as Record<string, unknown>,
      auth,
      signedHeaders
    });
    const reply = replies.shift();
    if (reply === undefined) return new Response("the fake has no reply left", { status: 500 });
    if ("json" in reply) {
      return new Response(JSON.stringify(reply.json), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json", ...(reply.errorType ? { "x-amzn-errortype": `${reply.errorType}:http://internal.amazon.com/` } : {}) }
      });
    }
    const frames = reply.events.map((entry) => "exception" in entry
      ? encodeAwsEventStreamMessage({
          headers: { ":message-type": "exception", ":exception-type": entry.exception, ":content-type": "application/json" },
          payload: JSON.stringify({ message: entry.message })
        })
      : encodeAwsEventStreamMessage({
          headers: { ":event-type": entry.type, ":content-type": "application/json", ":message-type": "event" },
          // Bedrock pads every event with a `p` field; the provider must ignore it.
          payload: JSON.stringify({ ...entry.event, p: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0" })
        }));
    // Split the frames across chunk boundaries, as a network would.
    const bytes = Uint8Array.from(frames.flatMap((frame) => [...frame]));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 37) controller.enqueue(bytes.slice(at, at + 37));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } });
  };
  return { fetch: fakeFetch as typeof fetch, requests };
}

function denied(message: string): Response {
  return new Response(JSON.stringify({ message }), {
    status: 403,
    headers: { "content-type": "application/json", "x-amzn-errortype": "AccessDeniedException:http://internal.amazon.com/" }
  });
}

/** A request as a server receives it: the absolute URL as sent, header pairs in order (a name may repeat), the body. */
export interface ReceivedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: string;
}

export type SigV4Verdict =
  | { readonly ok: true; readonly signedHeaders: readonly string[]; readonly canonicalRequest: string; readonly stringToSign: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Checks a request's `Authorization: AWS4-HMAC-SHA256 …` header the way an AWS service does, for
 * every service but S3: the path is normalized and encoded again, the query sorted, and each signed
 * header's values trimmed, whitespace-collapsed and comma-joined. On success it returns the
 * canonical request and string to sign it rebuilt, which the test suite compares with AWS's.
 */
export function verifyAwsSigV4(
  request: ReceivedRequest,
  expected: { readonly credentials: AwsCredentials; readonly region: string; readonly service: string }
): SigV4Verdict {
  const values = new Map<string, string[]>();
  for (const [name, value] of request.headers) values.set(name.toLowerCase(), [...(values.get(name.toLowerCase()) ?? []), value]);
  const header = (name: string): string | undefined => values.get(name)?.map((v) => v.trim().replace(/\s+/g, " ")).join(",");
  const authorization = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/
    .exec(header("authorization") ?? "");
  if (authorization === null) return { ok: false, reason: "Missing or malformed Authorization header." };
  const [, accessKeyId, shortDate, region, service, signedList, signature] = authorization as unknown as string[];
  if (accessKeyId !== expected.credentials.accessKeyId) return { ok: false, reason: "The security token included in the request is invalid." };
  if (region !== expected.region || service !== expected.service) {
    return { ok: false, reason: `Credential should be scoped to ${expected.region}/${expected.service}.` };
  }
  const amzDate = header("x-amz-date") ?? "";
  if (!amzDate.startsWith(shortDate!)) return { ok: false, reason: "x-amz-date does not match the credential scope." };
  const payloadHash = createHash("sha256").update(request.body).digest("hex");
  const declaredHash = header("x-amz-content-sha256");
  if (declaredHash !== undefined && declaredHash !== payloadHash) return { ok: false, reason: "x-amz-content-sha256 does not match the body." };
  const url = /^[a-z]+:\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?/i.exec(request.url);
  if (url === null) return { ok: false, reason: `Not an absolute URL: ${request.url}` };
  if (!values.has("host")) values.set("host", [url[1]!]);
  const signed = signedList!.split(";");
  const missing = signed.find((name) => !values.has(name));
  if (missing !== undefined) return { ok: false, reason: `The signed header ${missing} is not in the request.` };
  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalPath(url[2] ?? ""),
    canonicalQueryString(url[3] ?? ""),
    ...signed.map((name) => `${name}:${header(name)}`),
    "",
    signedList,
    payloadHash
  ].join("\n");
  const scope = `${shortDate}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
  const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest();
  const key = hmac(hmac(hmac(hmac(`AWS4${expected.credentials.secretAccessKey}`, shortDate!), region!), service!), "aws4_request");
  if (hmac(key, stringToSign).toString("hex") !== signature) {
    return { ok: false, reason: "The request signature we calculated does not match the signature you provided." };
  }
  return { ok: true, signedHeaders: signed, canonicalRequest, stringToSign };
}

/** RFC 3986: only `A-Z a-z 0-9 - . _ ~` stay as they are. */
const rfc3986 = (text: string): string => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Dot and empty segments dropped, then every segment encoded, so `%3A` on the wire is signed as `%253A`. */
function canonicalPath(path: string): string {
  const kept: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "..") kept.pop();
    else if (segment !== "" && segment !== ".") kept.push(segment);
  }
  return `/${kept.map(rfc3986).join("/")}${kept.length > 0 && path.endsWith("/") ? "/" : ""}`;
}

function canonicalQueryString(query: string): string {
  const decode = (text: string): string => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  return query.split("&").filter((pair) => pair.length > 0)
    .map((pair) => {
      const at = pair.includes("=") ? pair.indexOf("=") : pair.length;
      return [rfc3986(decode(pair.slice(0, at))), rfc3986(decode(pair.slice(at + 1)))] as const;
    })
    .sort(([ka, va], [kb, vb]) => (ka < kb ? -1 : ka > kb ? 1 : va < vb ? -1 : va > vb ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}
