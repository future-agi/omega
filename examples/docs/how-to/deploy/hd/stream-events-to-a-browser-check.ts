// The command behind "Check that it works" on "Stream events to a browser": start the server on a
// free local port, ask it one question with the browser-side reader, and print every event it
// streams back. The model's two turns are recorded OpenAI responses, so no key and no network are
// needed. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { AddressInfo } from "node:net";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { ask, createStreamingServer } from "./stream-events-to-a-browser.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";

/** The model calls get_weather, then answers from its result. */
export function fixture(): ReplayFixture {
  return {
    exchanges: [
      replyExchange(MODELS.openai, {
        id: "01",
        toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }]
      }, { stream: true, tools: ["get_weather"], userIncludes: ["Lisbon"] }),
      replyExchange(MODELS.openai, { id: "02", text: ANSWER }, {
        stream: true,
        toolResultIncludes: ["sunny, 24 degrees"]
      })
    ]
  };
}

/** Start the server, ask one question, and collect what the browser receives. */
export async function collect(message: string): Promise<[string, unknown][]> {
  const server = createStreamingServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const events: [string, unknown][] = [];
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`;
    await ask(url, message, (event, data) => events.push([event, data]));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return events;
}

export async function main() {
  const { result } = await withReplay(fixture(), () => collect("What's the weather in Lisbon today?"));
  const lines = result.map(([event, data]) => `${event.padEnd(5)} ${JSON.stringify(data)}`);
  for (const line of lines) console.log(line);
  return { events: result, lines };
}

if (process.argv[1] === import.meta.filename) await main();
