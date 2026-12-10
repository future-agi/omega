// Compiled by `pnpm --filter @omega/sdk typecheck`, not run: a checkpoint object the langgraph client answers is accepted whole by the calls that take one.
import type { RemoteAgentClient, RemoteThreadHistoryState } from "../src/index.js";

export async function roundTrip(client: RemoteAgentClient, state: RemoteThreadHistoryState) {
  const whole = state.checkpoint;
  await client.threads.updateState("t1", { values: { n: 1 }, checkpoint: whole });
  await client.threads.getHistory("t1", { checkpoint: whole });
  await client.threads.getHistory("t1", { before: whole });
  return client.threads.getState("t1", whole);
}
