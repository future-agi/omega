// The command behind "Check that it works": start the server from http-server.ts on a free local
// port, send it three real HTTP requests, and print each status and body. The model's reply is a
// recorded OpenAI response, so no key and no network are needed. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { AddressInfo } from "node:net";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { createAgentServer } from "./http-server.ts";

export const REPLY = "Yes. Gifts can be returned within 30 days with the gift receipt.";

/** One model turn: the question reaches the model, and it answers. */
export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, { id: "01", text: REPLY }, { tools: [], userIncludes: ["return a gift"] })
  ]
};

/** The three requests the page shows, as `[body, what it tests]`. */
export const REQUESTS: readonly string[] = [
  JSON.stringify({ message: "Can I return a gift?" }),
  JSON.stringify({ text: "wrong field" }),
  "not json"
];

export async function sendAll(port: number): Promise<string[]> {
  const lines: string[] = [];
  for (const body of REQUESTS) {
    const response = await fetch(`http://127.0.0.1:${port}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body
    });
    lines.push(`${response.status} ${await response.text()}`);
  }
  return lines;
}

export async function main() {
  const { result } = await withReplay(fixture, async () => {
    const server = createAgentServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      return await sendAll((server.address() as AddressInfo).port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  for (const line of result) console.log(line);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
