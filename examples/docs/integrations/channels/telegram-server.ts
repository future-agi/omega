// The Telegram webhook bot as a server you can deploy. Give setWebhook the URL
// https://<your host>/gateway/telegram/webhook and the same secret token.
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { TELEGRAM_PLATFORM } from "@omega/gateway";
import { createTelegramWebhook } from "./telegram.ts";

const MAX_BODY_BYTES = 1_000_000;

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export async function main(env = process.env) {
  const registry = createTelegramWebhook(
    env.TELEGRAM_BOT_TOKEN ?? "",
    env.TELEGRAM_WEBHOOK_SECRET ?? "" // (1)
  );
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/gateway/telegram/webhook") {
      return void res.writeHead(404).end();
    }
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
      .handle({ platform: TELEGRAM_PLATFORM, rawBody, header })
      .catch(() => ({ status: 500, body: { ok: false } })); // (3)
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
  server.listen(Number(env.PORT ?? 8080)); // (4)
  await once(server, "listening");
  return server;
}

if (process.argv[1] === import.meta.filename) await main();
