// The code behind "Put an agent in Slack or WhatsApp": one HTTP server that takes Slack Events API
// callbacks and WhatsApp Cloud API webhooks, checks each platform's signature, runs the agent, and
// sends the answer back through that platform's API.
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { agent, runAgent } from "@omega/core";
import {
  SLACK_PLATFORM,
  WHATSAPP_PLATFORM,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createSlackAdapter,
  createWhatsAppAdapter,
  decodeSlackEvent,
  decodeWhatsAppMessages,
  slackUrlVerificationIntercept,
  verifySlackSignature,
  verifyWhatsAppSignature,
  whatsAppChallenge,
  type GatewayBrain,
  type GatewayWebhookRegistry,
  type GatewayWebhookResult
} from "@omega/gateway";

// Step 1: the brain runs one agent turn per message.
const onCall = agent({
  name: "On-call assistant",
  instructions: "You answer incident reports. Reply in plain text, two sentences at most.",
  model: "openai:gpt-6-luna"
});

export const brain: GatewayBrain = {
  async runTurn({ sessionKey, source, text }) {
    const run = { sessionId: sessionKey, userId: `${source.platform}:${source.userId}` }; // (1)
    const result = await runAgent(onCall, text, { run });
    return String(result.content);
  }
};

// Step 2: register both platforms, each with its own secret, check, decoder and sender.
export function createChannels(
  env = process.env,
  allowed = new Set(env.ALLOWED_USERS?.split(",")) // (1)
) {
  const runner = createGatewayRunner({
    brain,
    authorize: (source) => allowed.has(`${source.platform}:${source.userId}`)
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: SLACK_PLATFORM,
    secret: env.SLACK_SIGNING_SECRET ?? "",
    verify: verifySlackSignature, // (2)
    intercept: slackUrlVerificationIntercept,
    decode: decodeSlackEvent,
    adapter: createSlackAdapter({ botToken: env.SLACK_BOT_TOKEN ?? "" })
  });
  registry.register({
    platform: WHATSAPP_PLATFORM,
    secret: env.WHATSAPP_APP_SECRET ?? "",
    verify: verifyWhatsAppSignature, // (3)
    verifyChallenge: whatsAppChallenge(env.WHATSAPP_VERIFY_TOKEN ?? ""),
    decode: decodeWhatsAppMessages,
    adapter: createWhatsAppAdapter({
      accessToken: env.WHATSAPP_ACCESS_TOKEN ?? "",
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID ?? ""
    })
  });
  return registry;
}

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

// Step 3: serve both from one route: GET is a setup handshake, POST a delivery.
export function createChannelServer(registry: GatewayWebhookRegistry): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = /^\/gateway\/(slack|whatsapp)\/webhook$/.exec(url.pathname);
    if (route === null) return void res.writeHead(404).end();
    const platform = route[1]!;
    const query = (name: string) => url.searchParams.get(name) ?? undefined;
    const header = (name: string) => [req.headers[name.toLowerCase()]].flat()[0];
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8"); // (1)
    const result: GatewayWebhookResult = req.method === "GET"
      ? registry.handleChallenge({ platform, query }) // (2)
      : await registry.handle({ platform, rawBody, header }).catch((error: unknown) => {
        console.error(error);
        return { status: 500, body: { ok: false } }; // (3)
      });
    if (result.text !== undefined) {
      return void res.writeHead(result.status, { "content-type": "text/plain" }).end(result.text);
    }
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
}

export async function main(env = process.env) {
  const server = createChannelServer(createChannels(env));
  await new Promise<void>((resolve) => server.listen(Number(env.PORT ?? 8080), resolve));
  return server;
}

if (process.argv[1] === import.meta.filename) await main();
