// Compiled by `pnpm --filter @omega/sdk typecheck`, not run: with no client the store and the hook keep the default RemoteAgentClient.
import { createRunStreamStore, type RemoteAgentClient, type RemoteClientLike } from "../src/index.js";
import { useStream } from "../src/react/index.js";

export function defaultClient(maybe: RemoteAgentClient | undefined) {
  const named: RemoteAgentClient = createRunStreamStore(undefined, { apiUrl: "https://agent.example/team" }).client;
  const searched = createRunStreamStore(undefined, { apiUrl: "https://agent.example/team" }).client.threads.search();
  const optional: RemoteAgentClient = createRunStreamStore(maybe, { apiUrl: "https://agent.example/team" }).client;
  const hook = () => {
    const viaHook: RemoteAgentClient = useStream({ apiUrl: "https://agent.example/team" }).client;
    const hookSearch = useStream({ apiUrl: "https://agent.example/team" }).client.threads.search();
    return [viaHook, hookSearch];
  };
  return [named, searched, optional, hook];
}

/** A client the app writes itself: `RemoteClientLike` is a public parameter type, so the package exports it. */
export function custom(base: RemoteAgentClient) {
  const like: RemoteClientLike = base;
  return like;
}
