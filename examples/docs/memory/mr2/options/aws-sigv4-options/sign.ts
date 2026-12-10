// AwsSigV4Options: sign one request with AWS Signature Version 4, the way the Neptune, Neptune
// Analytics and S3 Vectors stores sign theirs. Pure: nothing is sent.
import { signAwsRequestV4, type AwsCredentials } from "@omega/memory";

export async function main(credentials: AwsCredentials) {
  const now = new Date("2012-05-25T00:24:53.000Z"); // (1)
  const glacier = signAwsRequestV4({
    method: "PUT",
    url: "https://glacier.us-east-1.amazonaws.com/-/vaults/examplevault",
    headers: { "x-amz-glacier-version": "2012-06-01" },
    region: "us-east-1",
    service: "glacier",
    credentials,
    now
  });

  const body = new URLSearchParams({ query: "RETURN 1 AS ok" }).toString();
  const neptune = signAwsRequestV4({
    method: "POST",
    url: "https://my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182/openCypher", // (2)
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body, // (3)
    region: "us-east-1",
    service: "neptune-db",
    credentials: { ...credentials, sessionToken: "token-from-sts" }, // (4)
    now
  });

  const analytics = signAwsRequestV4({
    method: "POST",
    url: "https://g-0123456789.us-east-2.neptune-graph.amazonaws.com/queries",
    headers: { graphIdentifier: "g-0123456789", "content-type": "application/json" },
    body: "{}",
    region: "us-east-2",
    service: "neptune-graph",
    credentials,
    extraSignedHeaders: ["graphIdentifier"] // (5)
  });

  const vectors = signAwsRequestV4({
    method: "POST",
    url: "https://s3vectors.us-east-1.api.aws/PutVectors",
    body: "{}",
    region: "us-east-1",
    service: "s3vectors",
    credentials,
    contentSha256Header: true // (6)
  });
  return { glacier, neptune, analytics, vectors, body };
}
