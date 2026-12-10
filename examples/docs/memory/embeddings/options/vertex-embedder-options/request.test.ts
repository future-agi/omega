// The URL is built from location, project, model and apiVersion; getToken runs once per request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./request.ts";

test("the request goes to the regional predict endpoint with a fresh token each time", async () => {
  const { seen, id } = await main();
  const url = "https://europe-west4-aiplatform.googleapis.com/v1/projects/my-gcp-project" +
    "/locations/europe-west4/publishers/google/models/text-multilingual-embedding-002:predict";
  assert.deepEqual(seen, [
    { url, authorization: "Bearer token-1" },
    { url, authorization: "Bearer token-2" }
  ]);
  assert.equal(id, "vertex-embedder:text-multilingual-embedding-002+task_type");
});
