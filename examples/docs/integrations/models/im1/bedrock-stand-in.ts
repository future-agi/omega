// Test plumbing for the AWS Bedrock examples: a stand-in for the Bedrock runtime endpoint that
// answers ConverseStream in AWS event-stream frames, and checks each SigV4 signature with its own
// code from the bytes fetch received (a request signed wrongly gets Bedrock's 403). Also a
// throwaway AWS profile directory. Nothing here is shown on a page.
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAwsEventStreamMessage } from "@omega/core";
import { conceptVector } from "../../../memory/embeddings/embeddings-stand-in.ts";

import { markTestFetch } from "@omega/core/testing";
export const KEYS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };

/** Every variable the Bedrock route reads, so a developer's own AWS settings never reach a test. */
const AWS_VARIABLES = [
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE", "HOME"
];

/** Sets exactly these AWS variables (and a HOME with no AWS files) until the returned restore(). */
export function awsEnvironment(values: Record<string, string>): () => void {
  const saved = Object.fromEntries(AWS_VARIABLES.map((name) => [name, process.env[name]]));
  const home = mkdtempSync(join(tmpdir(), "omega-docs-bedrock-"));
  for (const name of AWS_VARIABLES) delete process.env[name];
  Object.assign(process.env, { HOME: home }, values);
  return () => {
    for (const name of AWS_VARIABLES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(home, { recursive: true, force: true });
  };
}

/** Writes `~/.aws/credentials` and `~/.aws/config` under the HOME awsEnvironment() made. */
export function writeAwsProfile(profile: string, region: string): void {
  const dir = join(process.env.HOME!, ".aws");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "credentials"), `[${profile}]\naws_access_key_id = ${KEYS.accessKeyId}\naws_secret_access_key = ${KEYS.secretAccessKey}\n`);
  writeFileSync(join(dir, "config"), `[profile ${profile}]\nregion = ${region}\n`);
}

export interface BedrockRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
  readonly signedHeaders: string;
}

type Turn = { readonly text: string } | { readonly toolUse: { readonly id: string; readonly name: string; readonly input: string } };

/** Replaces fetch with the stand-in; each request takes the next turn. Returns the requests and restore(). */
export function bedrockStandIn(turns: readonly Turn[], region: string): { requests: BedrockRequest[]; restore: () => void } {
  const requests: BedrockRequest[] = [];
  const queue = [...turns];
  const guarded = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const body = String(init?.body ?? "");
    const signedHeaders = verify(url, headers, body, region);
    if (signedHeaders === undefined) {
      return Response.json({ message: "The request signature we calculated does not match the signature you provided." }, {
        status: 403, headers: { "x-amzn-errortype": "InvalidSignatureException:http://internal.amazon.com/" }
      });
    }
    requests.push({ url, headers, body: JSON.parse(body) as Record<string, unknown>, signedHeaders });
    const turn = queue.shift();
    if (turn === undefined) return new Response("no turn left", { status: 500 });
    const usage = { inputTokens: 120, outputTokens: 15, totalTokens: 135 };
    const events: [string, Record<string, unknown>][] = "text" in turn
      ? [
          ["messageStart", { role: "assistant" }],
          ["contentBlockDelta", { contentBlockIndex: 0, delta: { text: turn.text.slice(0, 9) } }],
          ["contentBlockDelta", { contentBlockIndex: 0, delta: { text: turn.text.slice(9) } }],
          ["contentBlockStop", { contentBlockIndex: 0 }],
          ["messageStop", { stopReason: "end_turn" }],
          ["metadata", { usage, metrics: { latencyMs: 400 } }]
        ]
      : [
          ["messageStart", { role: "assistant" }],
          ["contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: turn.toolUse.id, name: turn.toolUse.name } } }],
          ["contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: turn.toolUse.input } } }],
          ["contentBlockStop", { contentBlockIndex: 0 }],
          ["messageStop", { stopReason: "tool_use" }],
          ["metadata", { usage, metrics: { latencyMs: 300 } }]
        ];
    const frames = events.map(([type, event]) => encodeAwsEventStreamMessage({
      headers: { ":event-type": type, ":content-type": "application/json", ":message-type": "event" },
      payload: JSON.stringify(event)
    }));
    return new Response(new Blob(frames as BlobPart[]).stream(), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
  }) as typeof fetch);
  return { requests, restore: () => { globalThis.fetch = guarded; } };
}

/** The signed header list when the SigV4 signature matches KEYS, else undefined. */
function verify(url: string, headers: Record<string, string>, body: string, region: string): string | undefined {
  const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/bedrock\/aws4_request, SignedHeaders=([^,]+), Signature=(\w+)$/
    .exec(headers.authorization ?? "");
  if (auth === null || auth[1] !== KEYS.accessKeyId || auth[3] !== region) return undefined;
  const [, , day, , signed, signature] = auth;
  const { host, pathname } = new URL(url);
  const values: Record<string, string> = { ...headers, host };
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const canonical = [
    "POST",
    // Bedrock, like every AWS service but S3, signs the already-encoded path encoded once more.
    pathname.split("/").map(encodeURIComponent).join("/"),
    "",
    ...signed!.split(";").map((name) => `${name}:${values[name]!.trim()}`),
    "",
    signed,
    hash(body)
  ].join("\n");
  const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
  const key = hmac(hmac(hmac(hmac(`AWS4${KEYS.secretAccessKey}`, day!), region), "bedrock"), "aws4_request");
  const toSign = ["AWS4-HMAC-SHA256", headers["x-amz-date"], `${day}/${region}/bedrock/aws4_request`, hash(canonical)].join("\n");
  return hmac(key, toSign).toString("hex") === signature ? signed : undefined;
}

export interface TitanRequest {
  readonly url: string;
  readonly body: { inputText: string; dimensions?: number };
  readonly signedHeaders: string;
}

/**
 * Replaces fetch with a stand-in for Titan Text Embeddings on InvokeModel until restore(): each signed
 * request gets `{ embedding }`, a concept vector of `dims` numbers. A wrong signature gets Bedrock's 403.
 */
export function titanStandIn(region: string, dims = 1024): { requests: TitanRequest[]; restore: () => void } {
  const requests: TitanRequest[] = [];
  const guarded = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const body = String(init?.body ?? "");
    const signedHeaders = verify(url, headers, body, region);
    if (signedHeaders === undefined) {
      return Response.json({ message: "The request signature we calculated does not match the signature you provided." }, { status: 403 });
    }
    const parsed = JSON.parse(body) as TitanRequest["body"];
    requests.push({ url, body: parsed, signedHeaders });
    return Response.json({ embedding: conceptVector(parsed.inputText, dims), inputTextTokenCount: 8 });
  }) as typeof fetch);
  return { requests, restore: () => { globalThis.fetch = guarded; } };
}
