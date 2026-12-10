// A2AHttpClientOptions trace, metadata, local and remote, with the request's traceId, runId and
// metadata: every exchange becomes interaction events in your trace sink.
import { A2AHttpClient, InMemoryTraceSink } from "@omega/core";

export async function main(cardUrl: string) {
  const trace = new InMemoryTraceSink();
  const client = new A2AHttpClient({
    agentCardUrl: cardUrl,
    headers: { Authorization: "Bearer fx-token" },
    trace, // (1)
    metadata: { team: "travel" }, // (2)
    local: { id: "travel-desk", name: "Travel desk" } // (3)
  });
  const exchange = await client.sendMessage(
    { content: "100 USD to EUR" },
    { traceId: "trip-42", runId: "run-7", metadata: { ticket: "T-9" } } // (4)
  );
  const events = await trace.list();
  console.log(`trace sink: ${events.map((event) => event.kind).join(", ")}`);
  console.log(`  trace ${events[0]?.traceId}, run ${events[0]?.runId}`);
  console.log(`from ${exchange.local.id} to ${exchange.remote.id}`); // (5)
  const { team, ticket } = exchange.interactionTrace.metadata ?? {};
  console.log(`metadata: team ${team}, ticket ${ticket}`);
  return { exchange, events };
}
