// Keep workflow runs in MongoDB: create the indexes once, then use the store like any run store.
// The store is imported from its built module; the package root does not export it yet.
import {
  MONGO_WORKFLOW_RUN_INDEXES,
  MongoWorkflowRunStore,
  type MongoWorkflowRunCollection
} from "@omega/core";
import { createOmega, defineWorkflow, inputStep, outputStep } from "@omega/core";

const hello = defineWorkflow({
  name: "Hello",
  steps: [inputStep(), outputStep("final", { inputFrom: "input" })]
});

type IndexedCollection = MongoWorkflowRunCollection & {
  createIndex(spec: Record<string, 1 | -1>, options: { name: string }): Promise<unknown>;
};

// Pass the official driver's collection: client.db("app").collection("omega_workflow_runs").
export async function main(collection: IndexedCollection) {
  for (const { name, spec } of MONGO_WORKFLOW_RUN_INDEXES) await collection.createIndex(spec, { name });
  const store = new MongoWorkflowRunStore({ collection });

  const input = { input: "Faster cold start" };
  const run = await createOmega().runWorkflow(hello, input.input);
  await store.save({ workflow: hello.workflow, input, run });

  const stored = (await store.get(run.id))!;
  const listed = await store.list("succeeded");
  return { id: stored.id, status: stored.status, listed: listed.map((record) => record.id) };
}

if (process.argv[1] === import.meta.filename) console.log("Pass a MongoDB collection to main().");
