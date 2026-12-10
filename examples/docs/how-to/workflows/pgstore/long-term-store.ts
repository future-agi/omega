import { PostgresWorkflowStore, bindWorkflowStore } from "@omega/core";
import type { PostgresQueryable, WorkflowStore } from "@omega/core";
import { RecordingClient } from "./fake-client.ts";

// Step 1: open the store on a PostgreSQL client. A `pg` Client or Pool fits `PostgresQueryable`.
export function openStore(client: PostgresQueryable): PostgresWorkflowStore {
  return new PostgresWorkflowStore({ client, table: "omega_workflow_store" }); // (1)
}

// Step 2: bind the store to one tenant, then write memory that any thread of the tenant can read.
export async function remember(store: WorkflowStore, orgId: string, workspaceId: string) {
  const memory = bindWorkflowStore(store, { orgId, workspaceId }); // (1)
  await memory.put(["users", "ada"], "diet", { text: "vegetarian", source: "chat" });
  await memory.put(["users", "ada"], "city", { text: "Lisbon", source: "profile" });
  await memory.put(["users", "grace"], "diet", { text: "vegan", source: "chat" });
  return memory;
}

// Step 3: later, in a new process, open the same table and read what the first process wrote.
export async function recall(store: WorkflowStore, orgId: string, workspaceId: string) {
  const memory = bindWorkflowStore(store, { orgId, workspaceId });
  const ada = await memory.search(["users", "ada"], { filter: { source: "chat" } }); // (1)
  const users = await memory.listNamespaces({ prefix: ["users"], maxDepth: 2 });
  return { diet: ada.map((item) => item.value.text), users: users.map((ns) => ns.join("/")) };
}

// Step 4: keep short-lived memory for an hour, and delete expired rows on a schedule.
export async function noteMood(store: WorkflowStore, orgId: string, workspaceId: string) {
  const memory = bindWorkflowStore(store, { orgId, workspaceId });
  await memory.put(["users", "ada"], "mood", { text: "busy" }, { ttlSeconds: 3600 }); // (1)
}

export async function cleanUp(store: PostgresWorkflowStore): Promise<number> {
  return store.sweep(); // (2)
}

export async function main(client: PostgresQueryable = new RecordingClient()) {
  await remember(openStore(client), "org-a", "workspace-a");
  const restarted = openStore(client);
  const found = await recall(restarted, "org-a", "workspace-a");
  const other = await recall(restarted, "org-b", "workspace-a");
  await noteMood(restarted, "org-a", "workspace-a");
  const swept = await cleanUp(restarted);
  console.log(`diet: ${found.diet.join(", ")}`);
  console.log(`users: ${found.users.join(", ")}`);
  console.log(`other tenant sees: ${other.users.length} users`);
  console.log(`expired rows deleted: ${swept}`);
  return { found, other, swept };
}

if (process.argv[1] === import.meta.filename) await main();
