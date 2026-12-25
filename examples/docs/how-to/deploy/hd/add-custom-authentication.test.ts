import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";

test("custom authentication establishes identity before operation authorization", async () => {
  assert.ok(
    existsSync(new URL("./add-custom-authentication.ts", import.meta.url)),
    "the runnable custom authentication example must exist"
  );
  const { main } = await import("./add-custom-authentication.ts");
  const { result, requests } = await withReplay({ exchanges: [] }, () => main());

  for (const response of [result.missing, result.invalid, result.deploymentToken]) {
    assert.equal(response.status, 401, "a custom hook has no deployment-token fallback");
    assert.deepEqual(response.body, {
      error: {
        code: "unauthorized",
        message: "No valid project identity. Keep the bearer token and send a valid user credential in x-omega-project-authorization; if you sent one, check that the project's authenticate hook accepts it.",
        details: { expects: "project_identity" }
      }
    });
  }
  assert.equal(result.allowed.status, 200);
  assert.deepEqual(result.allowed.body.runs, [], "the real Studio run listing is served");
  assert.equal(result.denied.status, 403);
  assert.deepEqual(result.denied.body, {
    error: { code: "forbidden", message: "Not permitted." }
  });
  const principal = { kind: "user", id: "reader", attributes: { role: "run-reader" } };
  assert.deepEqual(result.decisions, [
    { operationId: "listRuns", principal },
    { operationId: "listProjects", principal },
    { operationId: "getInfo", principal }
  ], "only authenticated requests reach policy, with the verified identity");
  assert.equal(requests.length, 0, "this example never calls a model");
});
