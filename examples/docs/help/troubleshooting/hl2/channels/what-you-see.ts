// The library-side "What you see" blocks of the Channels and gateway troubleshooting page. Each case
// passes one delivery to a webhook registry and prints the HTTP result the registry returns. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  ECHO_PLATFORM,
  signTimestampedRequest,
  type GatewayBrain,
  type GatewayLogEvent
} from "@omega/gateway";

const SECRET = "a-long-random-secret";
const body = (messageId: string, chatId = "cust-1") =>
  JSON.stringify({ chatId, text: "Invoice INV-2207 was charged twice.", messageId });

const answering: GatewayBrain = { runTurn: async () => "Refund issued for INV-2207." };
const failing: GatewayBrain = {
  runTurn: async () => {
    throw new Error("orders database is down");
  }
};

/** A registry for the echo platform in front of a runner that admits one customer. */
export function registry(options: { brain?: GatewayBrain; secret?: string; log?: GatewayLogEvent[] } = {}) {
  const runner = createGatewayRunner({
    brain: options.brain ?? answering,
    authorize: (source) => source.userId === "cust-1",
    onEvent: (event) => options.log?.push(event)
  });
  const webhooks = createGatewayWebhookRegistry({ runner });
  webhooks.register({ platform: ECHO_PLATFORM, secret: options.secret ?? SECRET, decode: decodeEchoBody });
  return webhooks;
}

type Delivery = { platform?: string; rawBody: string; headers?: Record<string, string> };

async function deliver(webhooks: ReturnType<typeof registry>, delivery: Delivery) {
  const result = await webhooks.handle({
    platform: delivery.platform ?? ECHO_PLATFORM,
    rawBody: delivery.rawBody,
    header: (name) => delivery.headers?.[name]
  });
  return `${result.status} ${JSON.stringify(result.body)}`;
}

const signed = (raw: string): Delivery => ({ rawBody: raw, headers: signTimestampedRequest(SECRET, raw) });

export const CASES: Readonly<Record<string, () => Promise<string>>> = {
  "invalid-signature": async () => {
    const raw = body("m1");
    const reserialized = JSON.stringify(JSON.parse(raw), null, 2); // the body a framework re-encoded
    return deliver(registry(), { rawBody: reserialized, headers: signTimestampedRequest(SECRET, raw) });
  },
  "not-configured": () => deliver(registry({ secret: "" }), signed(body("m1"))),
  "unknown-platform": () => deliver(registry(), { ...signed(body("m1")), platform: "slack" }),
  "invalid-body": () => deliver(registry(), signed("not json")),
  denied: () => deliver(registry(), signed(body("m9", "c-9"))),
  duplicate: async () => {
    const webhooks = registry();
    await deliver(webhooks, signed(body("m1")));
    return deliver(webhooks, signed(body("m1")));
  },
  "brain-throws": async () => {
    const log: GatewayLogEvent[] = [];
    const result = await deliver(registry({ brain: failing, log }), signed(body("m1")));
    const error = log.find((event) => event.kind === "error") as { error?: string } | undefined;
    return `${result}\nonEvent error: ${error?.error}`;
  }
};

export async function main(name = "invalid-signature"): Promise<string> {
  const run = CASES[name];
  if (run === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  return run();
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
