// Fix for "Durable run not found": the id is not in this store. List what the store holds, and make
// sure every process that submits, drains or reads runs opens the same store file.
import { FileDurableRunStore } from "@omega/core";

export async function main(storePath = ".omega/runs.json") {
  const store = new FileDurableRunStore(storePath); // (1)
  const runs = await store.list();
  return runs.map((run) => `${run.id} ${run.status} ${run.agent.id}`);
}
