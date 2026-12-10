import { readFileSync } from "node:fs";
import { A2AHttpClient } from "@omega/core";

// Call an Omega-served A2A agent with the Omega client. The bearer goes to the card and to the endpoint.
export async function main(origin: string, tokenFile: string) {
  const token = readFileSync(tokenFile, "utf8").trim();
  const headers = { Authorization: `Bearer ${token}` };
  const client = new A2AHttpClient({
    agentCardUrl: `${origin}/a2a/helper/.well-known/agent-card.json`,
    agentCardHeaders: headers,
    headers
  });
  const sent = await client.sendMessage({ content: "Ada", configuration: { blocking: true } });
  const v1 = await client.requestV1("SendMessage", {
    message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "Ada" }] },
    configuration: { returnImmediately: false }
  });
  const events: string[] = [];
  for await (const event of client.streamV1("SendStreamingMessage", {
    message: { messageId: "m2", role: "ROLE_USER", parts: [{ text: "Ada" }] }
  })) events.push(Object.keys(event)[0]!);
  return { sent, v1, events };
}

if (process.argv[1] === import.meta.filename) {
  console.log(JSON.stringify(await main(process.argv[2] ?? "http://127.0.0.1:8080", process.argv[3] ?? "run/token")));
}
