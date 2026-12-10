// The first wait reports its own key and reason; the second, with no options, reports its step id
// as the key and the default reason. One resume answers one wait, and the value is the step's output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./resume-key.ts";

type Waiting = { waiting: { resumeKey: string; reason: string } };

test("resumeKey and reason, and their defaults", async () => {
  const { first, second, third } = await main();
  assert.deepEqual(
    { key: (first.output as Waiting).waiting.resumeKey, reason: (first.output as Waiting).waiting.reason },
    { key: "docusign-envelope-42", reason: "Waiting for the signed contract." }
  );
  assert.equal(second.status, "waiting");
  assert.deepEqual(
    { key: (second.output as Waiting).waiting.resumeKey, reason: (second.output as Waiting).waiting.reason },
    { key: "payment", reason: "Workflow is waiting for external input." }
  );
  assert.equal(third.status, "succeeded");
  const signature = third.steps.find((s) => s.nodeId === "signature" && s.status === "succeeded")!;
  assert.deepEqual((signature.output as { value: unknown }).value, { signedBy: "Ana" });
  assert.deepEqual((third.output as { value: unknown }).value, { paid: 120 });
});
