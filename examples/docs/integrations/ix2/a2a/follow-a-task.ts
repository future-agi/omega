// Follow the tasks a remote agent works on: stream an answer as it arrives, look a task up, cancel
// one that is still running, and see the error a finished task gives.
import { A2AClientError, A2AHttpClient } from "@omega/core";

type Result = { kind?: string; id?: string; status?: { state: string }; history?: unknown[] };

export async function main(client: A2AHttpClient) {
  const streamed = await client.streamMessage({ content: "100 EUR to USD" }); // (1)
  const kinds = streamed.responses.map((response) => (response.result as Result).kind);
  console.log(`stream: ${kinds.join(", ")}`);

  const got = await client.getTask({ taskId: "task-1", historyLength: 1 }); // (2)
  const task = got.result as Result;
  console.log(`get task-1: ${task.status?.state}, ${task.history?.length} history message`);

  const later = await client.sendMessage({ content: "Quote 100 USD to GBP later" });
  const laterId = (later.result as Result).id!;
  const cancelled = await client.cancelTask({ taskId: laterId }); // (3)
  console.log(`cancel ${laterId}: ${(cancelled.result as Result).status?.state}`);

  try {
    await client.cancelTask({ taskId: "task-1" });
  } catch (error) {
    if (!(error instanceof A2AClientError)) throw error;
    console.log(`cancel task-1: ${error.message}`); // (4)
  }
  const resubscribed = await client.resubscribeTask({ taskId: laterId });
  const last = resubscribed.responses.at(-1)?.result as Result;
  console.log(`resubscribe ${laterId}: ${last.status?.state}`);
}
