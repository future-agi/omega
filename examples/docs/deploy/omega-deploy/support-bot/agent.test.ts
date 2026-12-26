// The project the deploy quickstart deploys: one agent entry, on the echo model, so it needs no key.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { studioRuntimeHooks } from "@omega/studio";
import { app, support } from "./agent.ts";

test("the project has one agent entry, the module and export its manifest names", async () => {
  const manifest = JSON.parse(await readFile(new URL("./omega.studio.json", import.meta.url), "utf8")) as {
    name: string;
    entries: unknown[];
  };
  assert.equal(manifest.name, "support-bot");
  assert.deepEqual(manifest.entries, [{ id: "support", kind: "agent", module: "./agent.ts", export: "support" }]);
  assert.equal(support.spec.id, "support");
  assert.equal(support.spec.model, "echo");
  // Studio calls it with its hooks.
  assert.equal(typeof app(studioRuntimeHooks()).runWorkflow, "function");
});
