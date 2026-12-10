// `routedFetch` is the router's logic as a client call: it asks one node, and follows one
// `409 lease_held` to the owner it names. `RoutedFetchInit` shapes the request it sends.
import { routedFetch } from "@omega/core";

export async function main(fetchImpl: typeof fetch = fetch) {
  const nodes = { "node-a": "http://10.0.0.1:8080", "node-b": "http://10.0.0.2:8080" };
  const result = await routedFetch(nodes, "acme", {
    path: "work", // (1)
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ step: 1 }), // (2)
    chooseInitialNode: () => "node-b", // (3)
    fetchImpl, // (4)
    signal: AbortSignal.timeout(10_000) // (5)
  });
  console.log(`${result.response.status} from ${result.routedTo} in ${result.hops} hop(s)`);
  return result;
}
