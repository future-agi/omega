// Reach a graph through a private endpoint, sign with temporary credentials, watch each request.
import { NeptuneAnalyticsMemoryStore, type AwsCredentials } from "@omega/memory";

export async function main(credentials: AwsCredentials) {
  const sent: string[] = [];
  const store = await NeptuneAnalyticsMemoryStore.open({
    neptuneAnalytics: {
      graphIdentifier: "g-0123456789", // (1)
      region: "eu-west-1", // (2)
      credentials, // (3)
      endpoint: "https://graph-proxy.internal.example.com", // (4)
      signingService: "neptune-graph", // (5)
      fetch: (input, init) => {
        sent.push(`${init?.method} ${input}`); // (6)
        return fetch(input, init);
      }
    }
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.close();
  return sent;
}
