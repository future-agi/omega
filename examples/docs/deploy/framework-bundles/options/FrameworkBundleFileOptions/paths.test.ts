// Each FrameworkBundleFileOptions field changes the file paths, or drops the manifest and the check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./paths.ts";

const REST = [
  "agents/support.json",
  "evals/support-desk-support-agent-eval.json",
  "optimizations/support-desk-support-agent-optimization.json"
];

test("basePath prefixes every path, manifestPath renames the manifest, includeManifest drops it", async () => {
  const result = await main();
  assert.deepEqual(result.atRoot, ["omega.framework.json", ...REST]);
  assert.deepEqual(result.underBase, ["dist/support-desk/omega.framework.json", ...REST.map((p) => `dist/support-desk/${p}`)]);
  assert.deepEqual(result.renamed, ["dist/support-desk/bundle.json", ...REST.map((p) => `dist/support-desk/${p}`)]);
  assert.deepEqual(result.noManifest.paths, REST);
  assert.equal(result.noManifest.manifest, undefined);
  assert.equal(result.checked, false, "with no manifest, prepareFramework runs no check");
});

test("the release plan's check command names the manifest by its manifestPath", async () => {
  const { renamedManifest } = await main();
  const plan = (renamedManifest as { metadata: { omega: { framework: { releaseCommandPlan: { commands: { args: string[] }[] } } } } })
    .metadata.omega.framework.releaseCommandPlan;
  assert.deepEqual(plan.commands[0]?.args, ["omega", "framework", "check", "dist/support-desk/bundle.json", "--json"]);
});
