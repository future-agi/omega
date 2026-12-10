// What Meta sends: the GET subscription check and two signed POSTs to the webhook of whatsapp.ts.
import { WHATSAPP_PLATFORM, signHmacHeader } from "@omega/gateway";
import { createWhatsAppWebhook, type WhatsAppConfig } from "./whatsapp.ts";

export async function main(config: WhatsAppConfig) {
  const registry = createWhatsAppWebhook(config);
  const query = new URLSearchParams({
    "hub.mode": "subscribe",
    "hub.verify_token": config.verifyToken,
    "hub.challenge": "1158201444"
  });
  const subscribe = registry.handleChallenge({ // (1)
    platform: WHATSAPP_PLATFORM,
    query: (name) => query.get(name) ?? undefined
  });
  const deliver = (value: object) => {
    const payload = { object: "whatsapp_business_account", entry: [{ changes: [{ value }] }] };
    const rawBody = JSON.stringify(payload);
    const signature = signHmacHeader(config.appSecret, rawBody); // (2)
    return registry.handle({
      platform: WHATSAPP_PLATFORM,
      rawBody,
      header: (name) => (name === "x-hub-signature-256" ? signature : undefined)
    });
  };
  const answers = {
    subscribe,
    message: await deliver({
      contacts: [{ wa_id: "15550100", profile: { name: "Ana" } }],
      messages: [
        { from: "15550100", id: "wamid.A1", type: "text", text: { body: "Is order 88 shipped?" } }
      ]
    }),
    receipt: await deliver({ statuses: [{ id: "wamid.B2", status: "read" }] }) // (3)
  };
  await registry.settled(); // the 202 came first; wait for the reply to be sent
  for (const [name, answer] of Object.entries(answers)) {
    console.log(`${name.padEnd(9)} ${answer.status} ${JSON.stringify(answer.body ?? answer.text)}`);
  }
  return answers;
}
