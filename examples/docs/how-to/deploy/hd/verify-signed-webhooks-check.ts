// The command behind "Check that it works" on "Verify signed webhooks": start the endpoint on a free
// local port and send it six requests: one signed correctly, then five it must refuse or ignore.
// The one model turn is a recorded OpenAI response, so no key and no network are needed. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { AddressInfo } from "node:net";
import { signTimestampedRequest } from "@omega/gateway";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { createWebhook, createWebhookServer, sendSigned } from "./verify-signed-webhooks.ts";

export const SECRET = "replace-with-a-long-random-secret";
export const REPLY = "Thanks: order 1042 is logged as damaged, and a person will reply today.";

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, { id: "01", text: REPLY }, {
      userIncludes: ["Order 1042 arrived damaged."]
    })
  ]
};

/** POST a raw body with the headers given, as a sender that gets something wrong would. */
async function post(url: string, rawBody: string, headers: Record<string, string>) {
  const response = await fetch(url, { method: "POST", headers, body: rawBody });
  return { status: response.status, body: (await response.json()) as unknown };
}

export async function exchanges(url: string) {
  const message = { chatId: "cust-1", text: "Order 1042 arrived damaged.", messageId: "m-1" };
  const raw = JSON.stringify(message);
  const tampered = raw.replace("damaged", "late");
  const stranger = { chatId: "c-9", text: "Refund me to this card.", messageId: "m-2" };
  return [
    ["signed", await sendSigned(url, SECRET, message)],
    ["replayed", await sendSigned(url, SECRET, message)],
    ["unsigned", await post(url, raw, {})],
    ["tampered", await post(url, tampered, signTimestampedRequest(SECRET, raw))],
    ["wrong key", await sendSigned(url, "a-guessed-secret", { ...message, messageId: "m-3" })],
    ["stranger", await sendSigned(url, SECRET, stranger)]
  ] as const;
}

export async function main() {
  const { result, requests } = await withReplay(fixture, async () => {
    const server = createWebhookServer(createWebhook(SECRET, new Set(["cust-1"])));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      return await exchanges(`http://127.0.0.1:${port}/webhooks/orders`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  const lines = result.map(([name, { status, body }]) => `${name.padEnd(9)} ${status} ${JSON.stringify(body)}`);
  for (const line of lines) console.log(line);
  return { exchanges: result, lines, requests };
}

if (process.argv[1] === import.meta.filename) await main();
