// Signed webhooks: the gateway's webhook registry behind a node:http server. Only requests signed
// with the shared secret, over a fresh timestamp and the exact bytes of the body, reach the agent.
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ECHO_PLATFORM,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  signTimestampedRequest,
  type GatewayWebhookRegistry
} from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

const MAX_BODY_BYTES = 64 * 1024;

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export function createWebhookServer(registry: GatewayWebhookRegistry): Server {
  return createServer(async (req, res) => {
    const route = /^\/gateway\/([a-z0-9-]+)\/webhook$/.exec(req.url ?? "");
    if (req.method !== "POST" || route === null) return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return void res.writeHead(413).end(); // (1)
      chunks.push(chunk);
    }
    const result = await registry.handle({
      platform: route[1]!,
      rawBody: Buffer.concat(chunks).toString("utf8"), // (2)
      header: (name) => [req.headers[name.toLowerCase()]].flat()[0]
    });
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
}

export async function main(secret = "replace-with-a-long-random-secret") {
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "cust-1"
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({ platform: ECHO_PLATFORM, secret, decode: decodeEchoBody }); // (3)

  const server = createWebhookServer(registry).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway/echo/webhook`;

  const post = async (label: string, body: string, signed: Record<string, string> = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    Object.assign(headers, signed); // (1)
    const response = await fetch(url, { method: "POST", headers, body });
    console.log(`${label.padEnd(9)} ${response.status} ${await response.text()}`);
    return response.status;
  };
  const text = "Invoice INV-2207 was charged twice.";
  const body = JSON.stringify({ chatId: "cust-1", text, messageId: "m1" });
  const stranger = JSON.stringify({ chatId: "c-9", text: "Refund me.", messageId: "m9" });
  const statuses = [
    await post("signed", body, signTimestampedRequest(secret, body)),
    await post("replayed", body, signTimestampedRequest(secret, body)),
    await post("unsigned", body),
    await post("tampered", body.replace("twice", "once"), signTimestampedRequest(secret, body)),
    await post("stranger", stranger, signTimestampedRequest(secret, stranger)),
    await post("malformed", "{}", signTimestampedRequest(secret, "{}"))
  ];
  server.close();
  return statuses;
}

if (process.argv[1] === import.meta.filename) await main();
