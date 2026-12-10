// Talk to an A2A agent that was not built with Omega: read its card, send a message, stream one,
// look the task up and try to cancel a finished task. The page runs it against an agent built with
// the official A2A JavaScript SDK, started in Docker (examples/docs/_fixtures/a2a-sdk-server).
import { A2AClientError, A2AHttpClient } from "@omega/core";

type Task = {
  kind?: string;
  id?: string;
  status?: { state: string };
  artifacts?: { parts: { text?: string }[] }[];
  artifact?: { parts: { text?: string }[] };
};
const text = (task: Task) =>
  (task.artifacts ?? []).flatMap((artifact) => artifact.parts).map((part) => part.text).join(" ");

export async function main(cardUrl = "http://127.0.0.1:41241/.well-known/agent-card.json") {
  const client = new A2AHttpClient({ agentCardUrl: cardUrl }); // (1)
  const { card } = await client.fetchAgentCard();
  console.log(`card: ${card.name}, protocol ${card.protocolVersion ?? "per interface (A2A 1.0 card)"}`);

  const sent = await client.sendMessage({ content: "250 USD to EUR" }); // (2)
  const task = sent.result as Task;
  console.log(`message/send: ${task.status?.state}, "${text(task)}"`);

  const streamed = await client.streamMessage({ content: "100 EUR to USD" }); // (3)
  const events = streamed.responses.map((response) => response.result as Task);
  const quoted = events.flatMap((event) => event.artifact?.parts ?? []).map((part) => part.text);
  console.log(`message/stream: ${events.map((event) => event.kind).join(", ")}; "${quoted.join(" ")}"`);

  const got = (await client.getTask({ taskId: task.id! })).result as Task; // (4)
  console.log(`tasks/get: ${got.status?.state}`);

  let cancel = "accepted";
  try {
    await client.cancelTask({ taskId: task.id! }); // (5)
  } catch (error) {
    if (!(error instanceof A2AClientError)) throw error;
    cancel = error.message.replace(task.id!, "<task id>");
  }
  console.log(`tasks/cancel on a finished task: ${cancel}`);
  return { card, task, events, got, cancel };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
