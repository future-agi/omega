// A channel server as its own process, end to end over real HTTP: a webhook signed the way the
// platform signs it goes in, the agent answers, and the reply goes out to the platform's API. Both
// the platform API and the model are a local stand-in (vendor-stand-in.ts), so nothing leaves the
// machine. The signatures are computed here with node:crypto, from each platform's documented
// scheme, not with @omega/gateway's own helpers.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/server-process.ts slack
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { startVendorStandIn } from "./vendor-stand-in.ts";

type Platform = "slack" | "telegram" | "whatsapp";
const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));

const SECRETS = { slack: "slack-signing-secret", telegram: "telegram-secret-token", whatsapp: "meta-app-secret" };
const SERVERS: Record<Platform, { file: string; env: Record<string, string> }> = {
  slack: { file: "slack-server.ts", env: { SLACK_SIGNING_SECRET: SECRETS.slack, SLACK_BOT_TOKEN: "xoxb-local" } },
  telegram: {
    file: "telegram-server.ts",
    env: { TELEGRAM_WEBHOOK_SECRET: SECRETS.telegram, TELEGRAM_BOT_TOKEN: "123456:local" }
  },
  whatsapp: {
    file: "whatsapp-server.ts",
    env: {
      WHATSAPP_APP_SECRET: SECRETS.whatsapp, WHATSAPP_VERIFY_TOKEN: "verify-me",
      WHATSAPP_ACCESS_TOKEN: "EAA-local", WHATSAPP_PHONE_NUMBER_ID: "1098765"
    }
  }
};

const hmac = (secret: string, text: string) => createHmac("sha256", secret).update(text, "utf8").digest("hex");

/** The body each platform posts, and the headers it signs it with. */
function delivery(platform: Platform, text: string): { body: string; headers: Record<string, string> } {
  if (platform === "slack") {
    const body = JSON.stringify({
      type: "event_callback",
      event: { type: "message", channel: "D0C1", channel_type: "im", user: "U024BE7LH", text, ts: "1758700001.000100" }
    });
    const ts = String(Math.floor(Date.now() / 1000));
    return { body, headers: { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hmac(SECRETS.slack, `v0:${ts}:${body}`)}` } }; // (1)
  }
  if (platform === "telegram") {
    const body = JSON.stringify({ update_id: 9001, message: { message_id: 17, from: { id: 42 }, chat: { id: 42, type: "private" }, text } });
    return { body, headers: { "x-telegram-bot-api-secret-token": SECRETS.telegram } }; // (2)
  }
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: {
      messaging_product: "whatsapp",
      contacts: [{ wa_id: "15550100", profile: { name: "Ana" } }],
      messages: [{ from: "15550100", id: "wamid.in1", type: "text", text: { body: text } }]
    } }] }]
  });
  return { body, headers: { "x-hub-signature-256": `sha256=${hmac(SECRETS.whatsapp, body)}` } }; // (3)
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function until<T>(check: () => T | undefined, what: string, timeoutMs = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Wait until the server answers any request, or fail if its process exits first. */
async function listening(url: string, exitCode: () => number | null, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (exitCode() !== null) throw new Error(`the server exited with ${exitCode()}`);
    if (await fetch(url).then(() => true, () => false)) return;
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for the server to listen");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function main(platform: Platform = (process.argv[2] as Platform | undefined) ?? "slack") {
  const vendor = await startVendorStandIn();
  const port = await freePort();
  const server = spawn(
    process.execPath,
    ["--import", "tsx", "--import", here("../../_shared/preload.ts"), "--import", here("./vendor-redirect.ts"), here(SERVERS[platform].file)],
    {
      env: {
        PATH: process.env.PATH ?? "", PORT: String(port), OPENAI_API_KEY: "not-a-real-key",
        OMEGA_DOCS_VENDOR_BASE: vendor.url, ...SERVERS[platform].env // (4)
      },
      stdio: ["ignore", "ignore", "inherit"]
    }
  );
  const lines: string[] = [];
  try {
    const url = `http://127.0.0.1:${port}/gateway/${platform}/webhook`;
    const post = async (body: string, headers: Record<string, string>) => {
      const response = await fetch(url, { method: "POST", body, headers });
      return `${response.status} ${await response.text()}`;
    };
    await listening(url, () => server.exitCode);

    const signed = delivery(platform, "Is order 88 shipped?");
    lines.push(`signed   -> ${await post(signed.body, signed.headers)}`);
    const forged = delivery(platform, "Is order 88 shipped?");
    const refused = platform === "telegram"
      ? await post(forged.body, {}) // (5)
      : await post(forged.body.replace("88", "89"), forged.headers);
    lines.push(`${platform === "telegram" ? "no token" : "tampered"} -> ${refused}`);
    const sends = await until(() => {
      const replies = vendor.platformCalls.filter((call) => ["sendMessage", "chat.postMessage", "messages"].includes(call.api));
      return replies.length > 0 ? replies : undefined;
    }, "the reply to reach the platform API");
    lines.push(`model saw: ${JSON.stringify(vendor.modelCalls.map((call) => call.lastUserText))}`);
    for (const call of vendor.platformCalls) {
      const auth = call.headers.authorization ?? (call.platform === "telegram" ? "bot token in the path" : "none");
      lines.push(`${platform} API ${call.api} (${auth}) ${JSON.stringify(call.body)}`);
    }
    for (const line of lines) console.log(line);
    return { lines, sends, vendor };
  } finally {
    server.kill();
    await vendor.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
