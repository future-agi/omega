// How the store reaches Databricks: the built-in fetch client configured by `databricks`, or your
// own transport in `client`. With `client` set, `databricks` is ignored.
import {
  DatabricksVectorSearchMemoryStore,
  createDatabricksVectorSearchFetchClient,
  type DatabricksVectorSearchTransport
} from "@omega/memory";

const indexes = {
  recordsIndex: "main.omega.memory_records",
  vectorsIndex: "main.omega.memory_vectors"
};

export async function main(workspaceUrl: string, token: string) {
  let fetched = 0;
  const counting: typeof fetch = (input, init) => {
    fetched += 1;
    return fetch(input, init);
  };
  const viaOptions = await DatabricksVectorSearchMemoryStore.open({
    databricks: { workspaceUrl, token, fetch: counting }, // (1)
    ...indexes
  });
  await viaOptions.close();

  const inner = createDatabricksVectorSearchFetchClient({ workspaceUrl, token });
  const seen: string[] = [];
  const client: DatabricksVectorSearchTransport = {
    request(method, path, body) {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body);
    }
  };
  const viaClient = await DatabricksVectorSearchMemoryStore.open({
    client,
    databricks: { workspaceUrl: "https://not-used.example", token: "not-used" }, // (3)
    ...indexes
  });
  await viaClient.close();

  const refused = await DatabricksVectorSearchMemoryStore.open({ ...indexes }).then(
    () => "opened",
    (error: Error) => error.message
  ); // (4)
  return { fetched, seen, refused };
}
