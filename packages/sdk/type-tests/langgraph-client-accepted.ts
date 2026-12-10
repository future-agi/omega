// Compiled by `pnpm --filter @omega/sdk typecheck`, not run: the client of @omega/sdk/langgraph goes wherever the SDK takes a client.
import { connect, createRunStreamStore, remoteGraph, type RemoteThread, type RemoteThreadList } from "../src/index.js";
import { useStream } from "../src/react/index.js";
import { Client } from "../src/langgraph/index.js";

export function accepted() {
  const client = new Client({ apiUrl: "https://agent.example/team", apiKey: "token" });
  const graph = remoteGraph(client, { entry: "support" });
  const store = createRunStreamStore(client);
  const langGraphStore = createRunStreamStore(client, { assistantId: "support" });
  const hook = () => useStream({ client, assistantId: "support" });
  // The store and the hook keep the type of the client they were given: arrays from the subpath client, pages from connect().
  const arrays: Promise<RemoteThread[]> = langGraphStore.client.threads.search();
  const pages: Promise<RemoteThreadList> = createRunStreamStore(connect("https://agent.example/team", { token: "token" }), { assistantId: "support" }).client.threads.search();
  const hooked = hook().client.threads.search;
  return [graph, store, langGraphStore, hook, arrays, pages, hooked];
}
