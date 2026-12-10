// A2AHttpClientOptions: where the card and the endpoint come from, which headers go out, and the
// fetch every request goes through.
import { A2AHttpClient, type JsonObject } from "@omega/core";

export async function main(cardUrl: string, card: JsonObject, endpointUrl: string) {
  const sent: string[] = [];
  const recording: typeof fetch = (input, init) => {
    sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`); // (1)
    return fetch(input, init);
  };

  const fromUrl = new A2AHttpClient({
    agentCardUrl: cardUrl, // (2)
    headers: { Authorization: "Bearer fx-token", "x-team": "travel" },
    fetch: recording
  });
  await fromUrl.sendMessage({ content: "100 USD to EUR" });
  const billing = { headers: { "x-team": "billing" } };
  await fromUrl.sendMessage({ content: "100 EUR to USD" }, billing); // (3)
  console.log(`agentCardUrl: ${sent.splice(0).join(", ")}`);

  const inline = new A2AHttpClient({
    agentCard: card, // (4)
    endpointUrl, // (5)
    headers: { Authorization: "Bearer fx-token" },
    fetch: recording
  });
  await inline.sendMessage({ content: "100 USD to GBP" });
  console.log(`agentCard + endpointUrl: ${sent.splice(0).join(", ")}`);
}
