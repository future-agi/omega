import assert from "node:assert/strict";
import { test } from "node:test";
import { app, lead, leadMissing } from "./agents.ts";

test("studio-project agents export lead, leadMissing, and a runnable app", async () => {
  assert.equal(lead.spec.id, "lead");
  assert.equal(leadMissing.spec.id, "lead-missing");
  const result = await app.run("lead", "Find out how bees share locations.");
  assert.equal(result.content, "Bees share locations with a waggle dance.");
});
