// Tutorial "Build a support desk", step 5: the desk answers in Slack. The gateway checks Slack's
// signature, drops redelivered events, runs one turn per conversation at a time, and posts the
// reply with the bot token.
import { EventEmitter, once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import {
  SLACK_PLATFORM,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createSlackAdapter,
  decodeSlackEvent,
  slackUrlVerificationIntercept,
  verifySlackSignature,
  type GatewayLogEvent,
  type GatewayWebhookRegistry
} from "@future-agi/omega-gateway";
import { createSupportDesk } from "./04-remember.ts";

export interface SlackDeskOptions {
  readonly signingSecret: string;
  readonly botToken: string;
  /** Slack user ids the desk answers. Everyone else is denied. */
  readonly customers: readonly string[];
  readonly file: string;
  readonly provider: ModelProvider;
  /** Sees what the gateway did with each message: received, duplicate, denied, replied or error. */
  readonly onEvent?: (event: GatewayLogEvent) => void;
}

export function createSlackDesk(options: SlackDeskOptions) {
  const desk = createSupportDesk(options.file, options.provider);
  const runner = createGatewayRunner({
    brain: {
      runTurn: async ({ sessionKey, source, text }) =>
        (await desk.reply(sessionKey, source.userId, text)).text // (1)
    },
    authorize: (source) => options.customers.includes(source.userId), // (2)
    onEvent: options.onEvent ?? (() => {})
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: SLACK_PLATFORM,
    secret: options.signingSecret, // (3)
    verify: verifySlackSignature,
    intercept: slackUrlVerificationIntercept,
    decode: decodeSlackEvent,
    adapter: createSlackAdapter({ botToken: options.botToken }) // (4)
  });
  return registry;
}

const MAX_BODY_BYTES = 1_000_000;

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export function createSlackServer(registry: GatewayWebhookRegistry) {
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/slack/events") return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return void res.writeHead(413).end();
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8"); // (1)
    const header = (name: string) => [req.headers[name.toLowerCase()]].flat()[0];
    const answer = await registry
      .handle({ platform: SLACK_PLATFORM, rawBody, header })
      .catch(() => ({ status: 500, body: { ok: false } }));
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
}

export async function main(
  env: NodeJS.ProcessEnv = process.env,
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const file = env.SUPPORT_DESK_FILE ?? ".omega/support-desk/conversations.json";
  mkdirSync(dirname(file), { recursive: true });
  const registry = createSlackDesk({
    signingSecret: env.SLACK_SIGNING_SECRET ?? "",
    botToken: env.SLACK_BOT_TOKEN ?? "",
    customers: (env.SLACK_CUSTOMER_IDS ?? "").split(","),
    file,
    provider
  });
  const server = createSlackServer(registry);
  server.listen(Number(env.PORT ?? 8080));
  await once(server, "listening");
  return server;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(process.env, providerFromCommandLine());
}
