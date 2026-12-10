// Reach S3 Vectors through a VPC endpoint, sign with temporary credentials, watch each request.
import { S3VectorsMemoryStore, type AwsCredentials } from "@omega/memory";

export async function main(credentials: AwsCredentials) {
  const sent: string[] = [];
  const store = await S3VectorsMemoryStore.open({
    vectorBucketName: "acme-agent-memory",
    s3Vectors: {
      region: "eu-west-1", // (1)
      credentials, // (2)
      endpoint: "https://s3vectors.vpce.internal.example.com", // (3)
      signingService: "s3vectors", // (4)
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
