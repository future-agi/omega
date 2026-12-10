// Supply the access token yourself, for example from the metadata server your platform runs, and
// watch every request the store sends. Or pass a service-account key you hold as JSON.
import {
  VertexVectorSearchMemoryStore,
  type VertexVectorSearchStoreOptions as IndexOptions
} from "@omega/core";

export async function main(index: IndexOptions, readToken: () => Promise<string>) {
  const sent: string[] = [];
  const store = await VertexVectorSearchMemoryStore.open({
    ...index,
    vertex: {
      tokenSource: readToken, // (1)
      fetch: (input, init) => {
        sent.push(`${init?.method} ${input}`); // (2)
        return fetch(input, init);
      }
    }
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.close();
  return sent;
}

export async function fromKeyJson(index: IndexOptions, keyJson: string) {
  const serviceAccount = JSON.parse(keyJson) as { client_email: string; private_key: string };
  const vertex = { serviceAccount }; // (3)
  const store = await VertexVectorSearchMemoryStore.open({ ...index, vertex });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.close();
}
