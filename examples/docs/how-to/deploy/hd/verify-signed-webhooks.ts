// The code behind "Verify signed webhooks": an agent behind an HTTP endpoint that answers only
// requests signed with a shared secret, over the exact bytes of the body, from senders you allow.
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { agent, runAgent } from "@omega/core";
import {
  ECHO_PLATFORM,
  GATEWAY_SIGNATURE_HEADER,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  signHmacHeader,
  signTimestampedRequest,
  verifyHmacSignature,
  verifyTimestampedSignature,
  type GatewayBrain,
  type GatewayWebhookRegistry,
  type HeaderAccessor
} from "@omega/gateway";

// Step 1: the brain runs one agent turn for each accepted message.
const orderDesk = agent({
  name: "Order desk",
  instructions: "Acknowledge the customer's message in one sentence.",
  model: "openai:gpt-6-luna"
});

export const brain: GatewayBrain = {
  async runTurn({ sessionKey, source, text }) {
    const run = { sessionId: sessionKey, userId: source.userId };
    const result = await runAgent(orderDesk, text, { run });
    return String(result.content);
  }
};

// Step 2: register the platform with its secret. Only listed senders reach the brain.
export function createWebhook(secret: string, allowedUsers: ReadonlySet<string>) {
  const runner = createGatewayRunner({
    brain,
    authorize: (source) => allowedUsers.has(source.userId) // (1)
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({ platform: ECHO_PLATFORM, secret, decode: decodeEchoBody }); // (2)
  return registry;
}

// Step 3: hand the registry the raw body, byte for byte.
const MAX_BODY_BYTES = 64 * 1024;

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export function createWebhookServer(registry: GatewayWebhookRegistry): Server {
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/webhooks/orders") {
      return void res.writeHead(404).end();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    }
    if (size > MAX_BODY_BYTES) return void res.writeHead(413).end();
    const rawBody = Buffer.concat(chunks).toString("utf8"); // (1)
    const header = (name: string) => [req.headers[name.toLowerCase()]].flat()[0];
    const result = await registry
      .handle({ platform: ECHO_PLATFORM, rawBody, header })
      .catch(() => ({ status: 500, body: { ok: false } })); // (2)
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
}

export async function main(env = process.env) {
  const secret = env.ORDERS_WEBHOOK_SECRET ?? ""; // (3)
  const server = createWebhookServer(createWebhook(secret, new Set(["cust-1"])));
  await new Promise<void>((resolve) => server.listen(Number(env.PORT ?? 8080), resolve));
  return server;
}

// Step 4: the sender signs a timestamp together with the exact bytes it sends.
export async function sendSigned(url: string, secret: string, message: object) {
  const rawBody = JSON.stringify(message);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...signTimestampedRequest(secret, rawBody) // (1)
    },
    body: rawBody
  });
  return { status: response.status, body: (await response.json()) as unknown };
}

// Variation: while senders move to a new secret, accept a signature made with either one.
export function registerWithOverlap(registry: GatewayWebhookRegistry, next: string, old: string) {
  const signedWith = (key: string, rawBody: string, header: HeaderAccessor) =>
    verifyTimestampedSignature(key, rawBody, header);
  registry.register({
    platform: ECHO_PLATFORM,
    secret: next,
    decode: decodeEchoBody,
    verify: (_secret, rawBody, header) => // (1)
      signedWith(next, rawBody, header) || signedWith(old, rawBody, header)
  });
}

// Variation: your own timestamp header and window, in place of the built-in scheme.
export const TIMESTAMP_HEADER = "x-webhook-timestamp";

export function verifyFresh(secret: string, rawBody: string, header: HeaderAccessor) {
  const stamp = header(TIMESTAMP_HEADER) ?? "";
  if (!(Math.abs(Date.now() / 1000 - Number(stamp)) <= 300)) return false; // (1)
  return verifyHmacSignature(secret, `${stamp}.${rawBody}`, header(GATEWAY_SIGNATURE_HEADER));
}

export function registerFresh(registry: GatewayWebhookRegistry, secret: string) {
  registry.register({
    platform: ECHO_PLATFORM,
    secret,
    decode: decodeEchoBody,
    verify: verifyFresh // (2)
  });
}

export function signFresh(secret: string, rawBody: string, now = Date.now()) {
  const stamp = String(Math.floor(now / 1000));
  return {
    [TIMESTAMP_HEADER]: stamp,
    [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(secret, `${stamp}.${rawBody}`) // (3)
  };
}

if (process.argv[1] === import.meta.filename) await main();
