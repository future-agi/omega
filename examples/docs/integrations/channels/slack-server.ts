// The Slack bot as a server you can deploy. In your Slack app, set the Events API request URL to
// https://<your host>/gateway/slack/webhook and subscribe to message events.
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { SLACK_PLATFORM } from "@omega/gateway";
import { createSlackWebhook } from "./slack.ts";

const MAX_BODY_BYTES = 1_000_000;

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export async function main(env = process.env) {
  const registry = createSlackWebhook(
    env.SLACK_SIGNING_SECRET ?? "", // (1)
    env.SLACK_BOT_TOKEN ?? ""
  );
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/gateway/slack/webhook") {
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
      .handle({ platform: SLACK_PLATFORM, rawBody, header }) // (3)
      .catch(() => ({ status: 500, body: { ok: false } }));
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
  server.listen(Number(env.PORT ?? 8080));
  await once(server, "listening");
  return server;
}

if (process.argv[1] === import.meta.filename) await main();
