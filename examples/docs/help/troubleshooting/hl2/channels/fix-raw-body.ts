// Fix for 401 invalid_signature: verify the exact bytes the platform sent. Read the raw body and
// hand it to the registry as it came; a body parsed and re-serialized first no longer matches.
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import type { GatewayWebhookRegistry } from "@omega/gateway";

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export function webhookServer(webhooks: GatewayWebhookRegistry): Server {
  return createServer(async (req, res) => {
    const route = /^\/gateway\/([a-z0-9-]+)\/webhook$/.exec(req.url ?? "");
    if (req.method !== "POST" || route === null) return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const result = await webhooks.handle({
      platform: route[1]!,
      rawBody: Buffer.concat(chunks).toString("utf8"), // (1)
      header: (name) => [req.headers[name.toLowerCase()]].flat()[0]
    });
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
}
