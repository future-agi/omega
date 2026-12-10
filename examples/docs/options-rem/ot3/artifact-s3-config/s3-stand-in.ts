// A stand-in for an S3-compatible service on loopback, for bucket.ts's test and output script. It
// checks each request's AWS Signature Version 4 (key id, region, clock, session token, payload hash
// and signature) against the credentials it was started with, and serves PUT with If-None-Match,
// HEAD, GET and ListObjectsV2 path-style (/<bucket>/<key>) from memory. It records every request.
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface StandInS3Options {
  readonly bucket?: string;
  readonly region?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  /** When set, every request must carry it as x-amz-security-token. */
  readonly sessionToken?: string;
}

export interface S3Request {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly headers: IncomingHttpHeaders;
  readonly status: number;
  readonly error?: string;
}

export const STAND_IN_S3 = {
  bucket: "omega-artifacts",
  region: "eu-west-1",
  accessKeyId: "stand-in-key-id",
  secretAccessKey: "stand-in-secret",
  sessionToken: "stand-in-session"
} as const;

const MAX_SKEW_MS = 15 * 60_000;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, value: string) => createHmac("sha256", key).update(value, "utf8").digest();
const rfc3986 = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The S3 error code for a request whose signature does not check out, or undefined when it does. */
function signatureError(
  method: string,
  url: URL,
  headers: IncomingHttpHeaders,
  body: Buffer,
  config: Required<Omit<StandInS3Options, "sessionToken">> & { sessionToken?: string }
): readonly [number, string] | undefined {
  const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
    String(headers.authorization ?? "")
  );
  if (!auth) return [403, "AccessDenied"];
  const [, keyId, date, region, signedHeaders, signature] = auth as unknown as string[];
  if (keyId !== config.accessKeyId) return [403, "InvalidAccessKeyId"];
  if (region !== config.region) return [400, "AuthorizationHeaderMalformed"];
  const amzDate = String(headers["x-amz-date"] ?? "");
  const time = Date.parse(amzDate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
  if (!Number.isFinite(time) || Math.abs(Date.now() - time) > MAX_SKEW_MS) return [403, "RequestTimeTooSkewed"];
  if (config.sessionToken !== undefined && headers["x-amz-security-token"] !== config.sessionToken) {
    return [403, "InvalidToken"];
  }
  const payloadHash = String(headers["x-amz-content-sha256"] ?? "");
  if (payloadHash !== sha256(body)) return [400, "XAmzContentSHA256Mismatch"];
  const names = signedHeaders!.split(";");
  const canonicalHeaders = names.map((name) => `${name}:${String(headers[name] ?? "").trim().replace(/\s+/g, " ")}\n`).join("");
  const query = [...url.searchParams.entries()]
    .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)))
    .map(([key, value]) => `${rfc3986(key)}=${rfc3986(value)}`)
    .join("&");
  const request = [method, url.pathname, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(request)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, date!), region!), "s3"), "aws4_request");
  return createHmac("sha256", key).update(toSign, "utf8").digest("hex") === signature ? undefined : [403, "SignatureDoesNotMatch"];
}

export async function startStandInS3(options: StandInS3Options = {}) {
  const config = {
    bucket: options.bucket ?? STAND_IN_S3.bucket,
    region: options.region ?? STAND_IN_S3.region,
    accessKeyId: options.accessKeyId ?? STAND_IN_S3.accessKeyId,
    secretAccessKey: options.secretAccessKey ?? STAND_IN_S3.secretAccessKey,
    ...(options.sessionToken !== undefined ? { sessionToken: options.sessionToken } : {})
  };
  const objects = new Map<string, Buffer>();
  const received: S3Request[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", "http://s3.local");
      const answer = (status: number, body: string | Buffer = "", error?: string) => {
        received.push({ method, path: url.pathname, search: url.search, headers: request.headers, status, ...(error ? { error } : {}) });
        const type = typeof body === "string" && body.startsWith("<") ? "application/xml" : "application/octet-stream";
        response.writeHead(status, { "content-type": type, "content-length": String(Buffer.byteLength(body)) });
        response.end(method === "HEAD" ? undefined : body);
      };
      const fail = (status: number, code: string) => answer(status, `<Error><Code>${code}</Code></Error>`, code);
      const refused = signatureError(method, url, request.headers, Buffer.concat(chunks), config);
      if (refused) return fail(refused[0], refused[1]);
      const [bucket = "", ...rest] = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const key = rest.join("/");
      if (bucket !== config.bucket) return fail(404, "NoSuchBucket");
      if (method === "GET" && key === "" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const contents = [...objects]
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, bytes]) => `<Contents><Key>${xml(name)}</Key><Size>${bytes.length}</Size></Contents>`)
          .join("");
        return answer(200, `<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`);
      }
      if (method === "PUT") {
        if (objects.has(key) && request.headers["if-none-match"] === "*") return fail(412, "PreconditionFailed");
        objects.set(key, Buffer.concat(chunks));
        return answer(200);
      }
      const stored = objects.get(key);
      if (method === "HEAD" || method === "GET") return stored ? answer(200, stored) : fail(404, "NoSuchKey");
      return fail(405, "MethodNotAllowed");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return { url: `http://127.0.0.1:${String(port)}`, objects, received, stop };
}
