// The A2A page's minimal example: read another team's Agent Card, check its security against your
// headers, send one message, and read the answer from the task the agent returns.
import { A2AHttpClient } from "@omega/core";

export async function main(cardUrl: string, token = process.env.FX_DESK_TOKEN) {
  const client = new A2AHttpClient({
    agentCardUrl: cardUrl, // (1)
    headers: token ? { Authorization: `Bearer ${token}` } : {}, // (2)
    authPolicy: "enforce" // (3)
  });

  const exchange = await client.sendMessage({ content: "250 USD to EUR" }); // (4)
  const task = exchange.result as {
    id: string;
    status: { state: string };
    artifacts: { parts: { text?: string }[] }[];
  };
  const answer = task.artifacts.flatMap((artifact) => artifact.parts).map((part) => part.text);
  console.log(`${task.id} ${task.status.state}: ${answer.join(" ")}`); // (5)
  console.log(`peer: ${exchange.agentCard?.name}, endpoint ${exchange.endpoint.id}`);
  return exchange;
}
