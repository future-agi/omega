// Compiled by `pnpm --filter @omega/sdk typecheck`, not run. The client of `connect()` and the root `Client` keep the page
// declarations of 5cbb7ef3 for threads.search and threads.getHistory (RemoteThreadList, RemoteThreadSelectedList,
// RemoteHistoryPage); the client of `@omega/sdk/langgraph` answers real arrays, as langgraph-sdk's ThreadsClient does.
import type {
  RemoteAgentClient, RemoteHistoryPage, RemoteThread, RemoteThreadHistoryState, RemoteThreadList, RemoteThreadSelected, RemoteThreadSelectedList
} from "../src/index.js";
import type { LangGraphAgentClient } from "../src/langgraph/index.js";

export async function omegaForms(client: RemoteAgentClient) {
  // The declarations of 5cbb7ef3: each answer is the page type it had.
  const page: RemoteThreadList = await client.threads.search({ limit: 5, sortBy: "updatedAt", sortOrder: "desc" });
  const selected: RemoteThreadSelectedList = await client.threads.search({ select: ["id", "name"] });
  const history: RemoteHistoryPage = await client.threads.getHistory("t1", { limit: 2, before: "cp1" });
  const total: number = page.total, next: number | null = page.nextOffset, before: string | null = history.before;
  const checkpointIds: string[] = history.items.map((item) => String(item.checkpoint.id));
  return [total, next, before, checkpointIds, selected.threads[0]?.id];
}

export async function nativeIsNotAList(client: RemoteAgentClient) {
  const page = await client.threads.search({ limit: 5 });
  // @ts-expect-error the page is not iterable: LangGraph's list is the answer of the client from @omega/sdk/langgraph.
  for (const thread of page) void thread;
  // @ts-expect-error the page has no list indices.
  const first = (await client.threads.getHistory("t1"))[0];
  // @ts-expect-error select is an option of the LangGraph-compatible client.
  await client.threads.getHistory("t1", { select: ["checkpoint"] });
  return first;
}

export async function langGraphForms(client: LangGraphAgentClient) {
  const ids: string[] = [];
  for (const thread of await client.threads.search({ limit: 5 })) ids.push(thread.id);
  const found: RemoteThread[] = await client.threads.search();
  const picked: RemoteThreadSelected[] = await client.threads.search({ select: ["thread_id", "name"] });
  const states = await client.threads.getHistory("t1");
  const first: RemoteThreadHistoryState = states[0]!;
  const values = states[0]!.values, parent = states[0]!.parent_checkpoint?.checkpoint_id;
  for (const state of states) ids.push(state.checkpoint.checkpoint_id);
  const real: RemoteThreadHistoryState[] = states.concat(states);
  const kept = await client.threads.getHistory("t1", { select: ["checkpoint"] });
  return [ids, found.length, picked[0]?.thread_id, first.next, values, parent, real, kept[0]?.checkpoint];
}
