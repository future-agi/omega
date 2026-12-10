// Sign with temporary credentials, name the signing service, and watch every request.
import { NeptuneMemoryStore, type AwsCredentials } from "@omega/memory";

export async function main(credentials: AwsCredentials) {
  const sent: string[] = [];
  const store = await NeptuneMemoryStore.open({
    neptune: {
      endpoint: "https://my-cluster.cluster-abc123.eu-west-1.neptune.amazonaws.com:8182", // (1)
      region: "eu-west-1", // (2)
      credentials, // (3)
      signingService: "neptune-db", // (4)
      fetch: (input, init) => {
        sent.push(`${init?.method} ${input}`); // (5)
        return fetch(input, init);
      }
    }
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.close();
  return sent;
}
