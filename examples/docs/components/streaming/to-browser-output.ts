// The output block under "Send the stream to a browser": starts to-browser.ts's server on a free
// loopback port, asks it one question against a recorded OpenAI stream (no key), and prints the
// body the browser receives.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { AddressInfo } from "node:net";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { chatServer } from "./to-browser.ts";

export const ANSWER = "Lisbon is the capital of Portugal.";

export async function main(): Promise<string> {
  const server = chatServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/?q=${encodeURIComponent("What is the capital of Portugal?")}`;
    const { result } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: ANSWER })] }, async () => {
      const reply = await fetch(url);
      return `content-type: ${reply.headers.get("content-type")}\n\n${await reply.text()}`;
    });
    return result;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

if (process.argv[1] === import.meta.filename) process.stdout.write(await main());
