// The AWS Bedrock page, Embeddings: the example against a stand-in for Titan Text Embeddings that
// checks every SigV4 signature. One signed InvokeModel request per text, and the ranking follows
// the returned vectors; a bad secret is refused and the search still answers on lexical vectors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./aws-bedrock-embedder.ts";
import { KEYS, awsEnvironment, titanStandIn } from "./bedrock-stand-in.ts";

const TITAN_URL = "https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.titan-embed-text-v2%3A0/invoke";

test("createBedrockEmbedder signs one InvokeModel request per text from the AWS variables", async (t) => {
  t.mock.method(console, "log", () => {});
  const restoreEnv = awsEnvironment({ AWS_ACCESS_KEY_ID: KEYS.accessKeyId, AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey });
  const standIn = titanStandIn("us-east-1", 1024);
  t.after(() => { standIn.restore(); restoreEnv(); });
  const { embedderId, results } = await main();
  assert.equal(embedderId, "bedrock-embedder:amazon.titan-embed-text-v2:0@1024");
  assert.deepEqual(results.map((result) => result.record.content), [
    "Quarterly revenue was 2.3M USD, up 15%.",
    "Customer churn dropped to 4.2% in Q3."
  ]);
  assert.equal(standIn.requests.length, 4, "three records and the question, one request each");
  assert.ok(standIn.requests.every((request) => request.url === TITAN_URL));
  assert.ok(standIn.requests.every((request) => request.signedHeaders === "accept;content-type;host;x-amz-content-sha256;x-amz-date"));
  assert.ok(standIn.requests.every((request) => Object.keys(request.body).join() === "inputText"));
});

test("a refused signature degrades the search to lexical vectors and says why", async (t) => {
  t.mock.method(console, "log", () => {});
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  const restoreEnv = awsEnvironment({ AWS_ACCESS_KEY_ID: KEYS.accessKeyId, AWS_SECRET_ACCESS_KEY: "not-the-secret" });
  const standIn = titanStandIn("us-east-1", 1024);
  t.after(() => { standIn.restore(); restoreEnv(); });
  const { results } = await main();
  assert.equal(standIn.requests.length, 0);
  assert.ok(results.length > 0, "the search still answers");
  assert.match(warnings[0] ?? "", /^Bedrock embeddings failed, using lexical vectors: bedrock embed failed: 403/);
});
