// WhatsAppAdapterOptions: accessToken, phoneNumberId and fetch. The adapter only sends: it cannot
// edit a message or show typing.
import { createWhatsAppAdapter } from "@omega/gateway";

export async function main(accessToken = process.env.WHATSAPP_ACCESS_TOKEN ?? "") {
  const urls: string[] = [];
  const whatsapp = createWhatsAppAdapter({
    accessToken, // (1)
    phoneNumberId: "1098765432", // (2)
    fetch: async (url, init) => { // (3)
      urls.push(String(url));
      return fetch(url, init);
    }
  });
  const sent = await whatsapp.send("15550100", "Order 88 left the warehouse today.");
  return {
    sent,
    urls,
    maxMessageLength: whatsapp.maxMessageLength,
    canEdit: whatsapp.edit !== undefined,
    canType: whatsapp.typing !== undefined
  };
}

if (process.argv[1] === import.meta.filename) await main();
