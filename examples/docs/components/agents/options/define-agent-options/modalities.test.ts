// `modalities`: checked against the provider when the run starts; an unsupported kind is a warning.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./modalities.ts";

test("declaring `image` on a text-only model degrades the contract with a warning, and the run goes ahead", async () => {
  const { result, contract } = await main();
  const data = contract?.data as { contract: { status: string; modalities: string[]; issues: { severity: string; code: string; message: string }[] } };

  assert.equal(result.content, "Echo: What does the screenshot show?");
  assert.equal(data.contract.status, "degraded");
  assert.deepEqual(data.contract.modalities, ["text", "image"]);
  const issue = data.contract.issues.find((i) => i.code === "model.declared_modalities_unsupported");
  assert.equal(issue?.severity, "warning");
  assert.equal(
    issue?.message,
    "Model provider echo does not advertise declared modalities: image. Runtime input may still be valid if it only uses supported parts."
  );
});
