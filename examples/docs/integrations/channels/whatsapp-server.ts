// The WhatsApp bot as a server you can deploy. In your Meta app, set the callback URL to
// https://<your host>/gateway/whatsapp/webhook with the same verify token.
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { WHATSAPP_PLATFORM } from "@omega/gateway";
import { createWhatsAppWebhook } from "./whatsapp.ts";

const MAX_BODY_BYTES = 1_000_000;

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export async function main(env = process.env) {
  const registry = createWhatsAppWebhook({
    appSecret: env.WHATSAPP_APP_SECRET ?? "",
    verifyToken: env.WHATSAPP_VERIFY_TOKEN ?? "",
    accessToken: env.WHATSAPP_ACCESS_TOKEN ?? "",
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID ?? ""
  });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/gateway/whatsapp/webhook") return void res.writeHead(404).end();
    if (req.method === "GET") { // (1)
      const query = (name: string) => url.searchParams.get(name) ?? undefined;
      const answer = registry.handleChallenge({ platform: WHATSAPP_PLATFORM, query });
      res.writeHead(answer.status, { "content-type": "text/plain" });
      return void res.end(answer.text ?? "");
    }
    if (req.method !== "POST") return void res.writeHead(405).end();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return void res.writeHead(413).end();
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8"); // (2)
    const header = (name: string) => [req.headers[name.toLowerCase()]].flat()[0];
    const result = await registry
      .handle({ platform: WHATSAPP_PLATFORM, rawBody, header })
      .catch(() => ({ status: 500, body: { ok: false } }));
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body)); // (3)
  });
  server.listen(Number(env.PORT ?? 8080));
  await once(server, "listening");
  return server;
}

if (process.argv[1] === import.meta.filename) await main();
