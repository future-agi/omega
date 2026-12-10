// PlatformWebhookEntry.decode: a non-JSON body, a callback to ignore, and a malformed request.
import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  signHmacHeader,
  type MessageEvent
} from "@omega/gateway";

function decodeSmsForm(rawBody: string): MessageEvent | undefined {
  const form = new URLSearchParams(rawBody); // (1)
  if (form.get("SmsStatus") === "delivered") return undefined; // (2)
  const from = form.get("From");
  const text = form.get("Body");
  if (from === null || text === null) throw new Error("not an SMS webhook"); // (3)
  return {
    source: { platform: "sms", chatId: from, userId: from, chatType: "dm" },
    text,
    ...(form.get("MessageSid") !== null ? { messageId: form.get("MessageSid")! } : {})
  };
}

export async function main() {
  const runner = createGatewayRunner({
    brain: { runTurn: async ({ text }) => `Got "${text}"` },
    authorize: () => true
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({ platform: "sms", secret: "sms-secret", decode: decodeSmsForm });

  const send = async (rawBody: string) => {
    const header = (name: string) =>
      name === "x-omega-gateway-signature" ? signHmacHeader("sms-secret", rawBody) : undefined;
    return registry.handle({ platform: "sms", rawBody, header });
  };
  return {
    message: await send("From=%2B15550100&Body=Where+is+my+parcel%3F&MessageSid=SM1"),
    receipt: await send("SmsStatus=delivered&MessageSid=SM1"),
    garbage: await send("hello")
  };
}

if (process.argv[1] === import.meta.filename) await main();
