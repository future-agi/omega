import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { discoverStudioProject, loadStudioProject, startStudioServer } from "@omega/studio";
import type { StudioRunView } from "@omega/studio-protocol";

const parentModel = "mistral:mistral-large-latest";
const childModel = "openai:gpt-4o-mini";
const fixed = { subagentModelPolicy: { mode: "fixed" }, subagentModelId: childModel };

// Exercise the same project manifest and run-start endpoint as the Dev and Serve walkthrough.
test("the keyless Studio project records fixed, allowed-list, inherited, and failed child choices", async (t) => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const state = join(root, ".omega");
  await mkdir(state, { recursive: true });
  const directory = await mkdtemp(join(state, "subagent-model-studio-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtures = new URL("./studio-project/", import.meta.url);
  await mkdir(join(directory, "node_modules/@omega"), { recursive: true });
  await symlink(join(root, "packages/core"), join(directory, "node_modules/@omega/core"), "junction");
  for (const file of ["agents.mjs", "omega.studio.json"]) {
    await copyFile(new URL(file, fixtures), join(directory, file));
  }
  const { project } = await loadStudioProject(discoverStudioProject(directory));
  assert.deepEqual(project.entries.map(({ id, loadError }) => [id, loadError]), [
    ["lead", undefined], ["lead-missing", undefined]
  ]);
  const server = await startStudioServer({ project, store: new InMemoryWorkflowRunStore() });
  try {
    const post = (fields: Record<string, unknown>) => fetch(`${server.url}/studio/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: JSON.stringify({ entry: "lead", input: "Find out how bees share locations.", ...fields })
    });
    const chosen = await post({ ...fixed, onCompletion: "keep" });
    assert.equal(chosen.status, 200);
    const chosenRun = await chosen.json() as StudioRunView;
    assert.equal(chosenRun.status, "succeeded");
    assert.ok(chosenRun.threadId);
    assert.deepEqual(chosenRun.subagentModel, {
      policy: { mode: "fixed" }, requested: childModel, effective: childModel
    });

    const allowed = await post({
      subagentModelPolicy: { mode: "allowed-list", modelIds: [childModel] }, subagentModelId: childModel
    });
    assert.equal(allowed.status, 200);
    assert.deepEqual((await allowed.json() as StudioRunView).subagentModel, {
      policy: { mode: "allowed-list", modelIds: [childModel] }, requested: childModel, effective: childModel
    });

    const omitted = await post({ subagentModelPolicy: { mode: "allowed-list", modelIds: [parentModel] } });
    assert.equal(omitted.status, 200);
    assert.deepEqual((await omitted.json() as StudioRunView).subagentModel, {
      policy: { mode: "allowed-list", modelIds: [parentModel] }, effective: parentModel
    });

    const inherit = { subagentModelPolicy: { mode: "inherit" } };
    const inherited = await post(inherit);
    assert.equal(inherited.status, 200);
    assert.deepEqual((await inherited.json() as StudioRunView).subagentModel, {
      policy: { mode: "inherit" }, effective: parentModel
    });
    const override = await post({ model: childModel, ...inherit });
    assert.equal(override.status, 200);
    assert.deepEqual((await override.json() as StudioRunView).subagentModel, {
      policy: { mode: "inherit" }, effective: childModel
    });

    const invalid = await post({ subagentModelPolicy: { mode: "allowed-list", modelIds: [childModel, "not valid"] } });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), {
      error: {
        code: "subagent_model_invalid",
        message: "subagentModelPolicy.modelIds[1] must be 1 to 200 characters with no whitespace",
        details: { field: "subagentModelPolicy" }
      }
    });

    const missing = await post({ ...fixed, entry: "lead-missing", onCompletion: "keep" });
    assert.equal(missing.status, 200);
    const missingRun = await missing.json() as StudioRunView;
    assert.equal(missingRun.status, "failed");
    const failed = missingRun.steps.find((step) => step.status === "failed");
    assert.equal(failed?.error, `Unknown model "${childModel}". The agent tool's child run has no provider for this subagent model: ` +
      `the app passed to createAgentTool({ app, agentId }) does not register "${childModel}"; registering it only on the parent app is not enough.`);
    assert.deepEqual(failed?.metadata?.subagentModelFailure, { model: childModel, registration: "child-app" });
    assert.deepEqual(missingRun.subagentModel, chosenRun.subagentModel);
  } finally {
    await server.close();
  }
});
