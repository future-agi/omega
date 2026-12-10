// recordInteractionTraceToTraceSink: write an exchange's interaction trace into a trace sink the
// client was not given, such as an audit log, under trace and run ids you choose.
import { A2AHttpClient, InMemoryTraceSink, recordInteractionTraceToTraceSink } from "@omega/core";

export async function main(cardUrl: string) {
  const client = new A2AHttpClient({
    agentCardUrl: cardUrl,
    headers: { Authorization: "Bearer fx-token" }
  });
  const { interactionTrace } = await client.sendMessage({ content: "100 USD to EUR" }); // (1)
  const audit = new InMemoryTraceSink();

  const plain = await recordInteractionTraceToTraceSink(interactionTrace, audit); // (2)
  const sameId = plain[0]?.traceId === interactionTrace.id;
  console.log(`defaults: trace is the interaction trace's id ${sameId}, run ${plain[0]?.runId}`);

  const filed = await recordInteractionTraceToTraceSink(interactionTrace, audit, {
    traceId: "audit-2026-09", // (3)
    runId: "nightly-fx-check"
  });
  console.log(`options: trace ${filed[0]?.traceId}, run ${filed[0]?.runId}`);

  const preview = await recordInteractionTraceToTraceSink(interactionTrace, undefined); // (4)
  const held = (await audit.list()).length;
  console.log(`no sink: ${preview.length} events returned; audit sink holds ${held}`);
  return { interactionTrace, audit };
}
