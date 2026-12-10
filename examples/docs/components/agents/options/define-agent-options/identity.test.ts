// `id`, `name`, `version`, `description` and `metadata` shape the spec; none of them reaches the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./identity.ts";

test("agent() derives the id from the name, copies the labels, and sends the model only the instructions", async () => {
  const { result, requests } = await withReplay({ exchanges: [answer("Order A-1042 has shipped.")] }, main);

  assert.equal(result.derivedId, "order-support", "`Order support!` becomes `order-support`");
  assert.equal(result.spec.id, "support-v2");
  assert.equal(result.spec.version, "2026-09");
  assert.equal(result.spec.description, "Answers order-status questions for the web shop.");
  assert.deepEqual(result.spec.metadata, { team: "commerce", ticketQueue: "orders" });
  assert.equal(result.result.agentId, "support-v2", "runs and traces key on the id");

  const body = JSON.stringify(requests[0]!.body);
  assert.equal(requests[0]!.view.system, "Answer order questions in one sentence.");
  for (const label of ["Order support", "2026-09", "web shop", "commerce", "support-v2"]) {
    assert.ok(!body.includes(label), `${label} is not sent to the model`);
  }
});
