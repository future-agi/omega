// The Slack bot, acknowledging each event before the turn runs, so Slack never waits on the model.
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import {
  createGatewayRunner,
  createSlackAdapter,
  decodeSlackEvent,
  deliverStreaming,
  slackUrlVerificationIntercept,
  verifySlackSignature,
  type MessageEvent
} from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

const MAX_BODY_BYTES = 1_000_000;

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export async function main(env = process.env) {
  const signingSecret = env.SLACK_SIGNING_SECRET ?? "";
  const adapter = createSlackAdapter({ botToken: env.SLACK_BOT_TOKEN ?? "" });
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "U024BE7LH"
  });
  const inFlight = new Set<Promise<unknown>>();
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/gateway/slack/webhook") return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return void res.writeHead(413).end();
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const header = (name: string) => [req.headers[name.toLowerCase()]].flat()[0];
    if (!verifySlackSignature(signingSecret, rawBody, header)) return void res.writeHead(401).end(); // (1)
    const handshake = slackUrlVerificationIntercept(rawBody); // (2)
    if (handshake !== undefined) {
      res.writeHead(handshake.status, { "content-type": "application/json" });
      return void res.end(JSON.stringify(handshake.body));
    }
    let event: MessageEvent | undefined;
    try {
      event = decodeSlackEvent(rawBody);
    } catch {
      return void res.writeHead(400).end();
    }
    res.writeHead(200).end(); // (3)
    if (event === undefined) return;
    const delivery: Promise<unknown> = deliverStreaming({ adapter, runner, event }) // (4)
      .catch((error: unknown) => console.error("slack delivery failed", error))
      .finally(() => inFlight.delete(delivery));
    inFlight.add(delivery);
  });
  server.listen(Number(env.PORT ?? 8080));
  await once(server, "listening");
  return { server, settled: () => Promise.all(inFlight) }; // (5)
}

if (process.argv[1] === import.meta.filename) await main();
